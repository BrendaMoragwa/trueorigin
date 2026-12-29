#!/usr/bin/env node
// builds skills-index.json from three kinds of source (docs/adr/0005):
//   company    the list's claims, checked two ways (docs/adr/0004): the company's page still names the
//              repo, and the repo's owner is a GitHub organization verified for the company's site
//   directory  the repos a public plugin directory points at. the list names the directories
//   community  skill repos found by their GitHub topics, above a floor on stars. nobody vouches for these
// then it fingerprints every version of every skill in those repos, read from git history without
// downloading file contents (a blob:none partial clone), and adds the fingerprints of skills reported
// as malicious (data/skills/known-bad.json), minus any hash a skill on the index shares.
// runs nightly in ci (.github/workflows/skill-index.yml). needs git, `npm run build` first, and
// GITHUB_TOKEN: any token will do, it only reads public data.
//
//   node scripts/build-skill-index.mjs [--sources data/skills/verified-sources.json] [--known-bad data/skills/known-bad.json]
//        [--out skills-index.json] [--cache .cache/skill-index] [--previous yesterdays-skills-index.signed]
//        [--proof-only] [--discover-only]

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { mapLimit } from '../dist/core/limit.js';
import { INDEX_BUDGET, withinBudget } from '../dist/skills/budget.js';
import { encodeSketch, folderDigest, lineSketch, sampleOf } from '../dist/skills/fingerprint.js';
import { frontMatter } from '../dist/skills/frontmatter.js';
import { badProblems, indexBad } from '../dist/skills/known-bad.js';
import { INDEX_SCHEMA, plainName } from '../dist/skills/official.js';
import { backed, lookAlikes, namesRepo, orgProof, ownersQuery, siteProof } from '../dist/skills/proof.js';
import { openSigned } from '../dist/skills/signature.js';
import { approved, onSite, sourceProblems } from '../dist/skills/sources.js';
import { AGENT, firstLine, readPage, retry, shown, suffixList } from './lib/web.mjs';

const run = promisify(execFile);
const { values: args } = parseArgs({
  options: {
    sources: { type: 'string', default: 'data/skills/verified-sources.json' },
    'known-bad': { type: 'string', default: 'data/skills/known-bad.json' },
    out: { type: 'string', default: 'skills-index.json' },
    cache: { type: 'string', default: '.cache/skill-index' },
    // yesterday's index: the last answer for a proof page that can't be read tonight
    previous: { type: 'string' },
    // check the claims and stop. exits 1 if any has no proof: this is what a pull request to the list runs
    'proof-only': { type: 'boolean', default: false },
    // list the directory and community repos the build would read, and stop. needs no token
    'discover-only': { type: 'boolean', default: false },
  },
});

// enough history for any real skill; a folder changed more often than this keeps its newest versions
const MAX_VERSIONS = 400;
const REF = 'refs/trueorigin/head';
// a plugin directory's listing. anthropic's is 200 KB
const MAX_LISTING = 8 * 1024 * 1024;
// repos fetched at the same time. git and the network do the work, so more than this mostly adds retries
const CLONES = 6;
// in the index each skill also says which source it belongs to, and ends with a comma
const SOURCE_FIELD = '"source":99999,'.length + 1;
const REPO_NAME = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

const list = JSON.parse(await readFile(args.sources, 'utf8'));
const problems = sourceProblems(list);
if (problems.length) {
  console.error(`${args.sources} has problems:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
const badList = JSON.parse(await readFile(args['known-bad'], 'utf8'));
const badIssues = badProblems(badList);
if (badIssues.length) {
  console.error(`${args['known-bad']} has problems:\n  ${badIssues.join('\n  ')}`);
  process.exit(1);
}

// every repo a company claims, proven or not: one that failed its proof must not come back as a community repo
const claimed = new Set(list.entries.flatMap((c) => c.repos.map((r) => r.repo.toLowerCase())));

if (args['discover-only']) {
  for (const s of await unclaimedRepos()) console.log(`${s.kind.padEnd(9)} ${s.repo.padEnd(50)} ${s.company}${s.community ? `  ${s.community.stars} stars, since ${s.community.since}` : ''}${s.state === 'retired' ? '  (archived)' : ''}`);
  process.exit(0);
}

const { claims, held } = await checkClaims(list.entries);
const unproven = await report(claims, held, list.entries);
if (args['proof-only']) process.exit(unproven ? 1 : 0);

// every repo with skills, in the index's order: the list's companies, then directory, then community
const repos = [];

// each repo has its own clone, so a few can be read at once
const official = claims.filter((c) => c.ok);
const read = await mapLimit(official, CLONES, ({ company, r }) => repoSkills(r, company));
for (const [i, { company, r, proof }] of official.entries()) {
  const { found, others } = read[i];
  repos.push({ source: { kind: 'company', company: company.company, repo: r.repo.toLowerCase(), state: r.state, proof, ...(others.length && { others }) }, found });
  console.error(`${r.repo}: ${found.length} skills${others.length ? `, left out ${others.length} plugins by others (${others.map(([, by]) => by).join(', ')})` : ''}`);
}

// repos nobody on the list claims. one that can't be read tonight is left out, it doesn't stop the build
const extra = await unclaimedRepos();
const more = await mapLimit(extra, CLONES, async (e) => {
  try {
    const { found } = await repoSkills({ repo: e.repo }, { company: e.company });
    // said as each one finishes: a few hundred repos are most of an hour the first time
    console.error(`${e.repo}: ${found.length ? `${found.length} skills` : 'no skills'} (${e.kind})`);
    return found;
  } catch (err) {
    // git asks for a login when a repo is private or gone, and there's nobody here to type one
    const why = firstLine(err);
    console.error(`${e.repo}: left out (${/could not read Username/.test(why) ? 'private or gone' : why})`);
    return [];
  }
});
const total = { directory: 0, community: 0 };
const empty = { directory: 0, community: 0 };
for (const [i, e] of extra.entries()) {
  total[e.kind]++;
  if (!more[i].length) {
    empty[e.kind]++;
    continue;
  }
  repos.push({ source: { kind: e.kind, company: e.company, repo: e.repo, state: e.state, proof: e.proof, ...(e.community && { community: e.community }) }, found: more[i] });
}
console.error(`${total.directory - empty.directory} of ${total.directory} directory repos and ${total.community - empty.community} of ${total.community} community repos have skills`);

const sites = [];
for (const company of list.entries) {
  if (company.index && !held.has(company.company)) sites.push(await siteIndex(company, company.index));
}

// a checker opens the whole index, so it has a size limit (src/skills/budget.ts), and the community
// repos have a share of it (max_mib on the list). the ones that don't fit are left out, least starred
// first. the reported list is weighed whole: what gets taken out of it below only makes it smaller
const room = INDEX_BUDGET - bytes({ sites, bad: badList }) - 1024;
const share = (list.community?.max_mib ?? 0) * 1024 * 1024;
const weights = repos.map(({ source, found }) => ({ kind: source.kind, stars: source.community?.stars ?? 0, bytes: weight(source, found) }));
const keep = withinBudget(weights, room, share);
if (!keep) {
  console.error(`the company and directory repos alone are over the index's ${mib(INDEX_BUDGET)} MiB (INDEX_BUDGET in src/skills/budget.ts)`);
  process.exit(1);
}

const sources = [];
const skills = [];
let versions = 0;
let full = 0;
for (const [i, { source, found }] of repos.entries()) {
  if (!keep[i]) {
    console.error(`${source.repo}: left out, no room (${weights[i].stars} stars, ${found.length} skills, ${(weights[i].bytes / 1024).toFixed(0)} KiB)`);
    full++;
    continue;
  }
  const at = sources.push(source) - 1;
  for (const s of found) skills.push({ source: at, ...s });
  versions += found.reduce((n, s) => n + s.versions.length, 0);
}
if (full) console.error(`${full} community repos left out: they share ${mib(Math.min(share, room))} MiB of the index`);

// a reported sample that is also a published version of a skill on the index is a mislabel, and a
// file it shares with one proves nothing. neither goes in
const published = new Set(skills.flatMap((s) => s.versions.map(([d]) => d)));
for (const set of badList.sets) {
  for (const [digest, { name }] of Object.entries(set.skills)) {
    if (!published.has(digest)) continue;
    console.error(`known-bad: ${set.source}: ${name} is a version of a skill on the index, left out`);
    delete set.skills[digest];
  }
}
const bad = indexBad(badList, new Set(skills.flatMap((s) => Object.values(s.files))));

const index = { schema: INDEX_SCHEMA, built: new Date().toISOString(), sources, skills, sites, bad };
const json = `${JSON.stringify(index)}\n`;
// the weights above are a little generous, so this can't happen. if it does, yesterday's index stays up
if (Buffer.byteLength(json) > INDEX_BUDGET) {
  console.error(`the index came to ${mib(Buffer.byteLength(json))} MiB, over its ${mib(INDEX_BUDGET)} MiB`);
  process.exit(1);
}
await writeFile(args.out, json);
const reported = bad.reduce((n, b) => n + Object.keys(b.digests).length, 0);
console.error(`${sources.length} repos, ${skills.length} skills, ${versions} versions, ${sites.length} sites, ${reported} reported skills, ${mib(Buffer.byteLength(json))} MiB -> ${args.out}`);

function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

/** what a repo adds to the index: its source line and its skills, each with the position of its source */
function weight(source, found) {
  return bytes(source) + 1 + found.reduce((n, s) => n + bytes(s) + SOURCE_FIELD, 0);
}

function mib(n) {
  return (n / 1024 / 1024).toFixed(1);
}

/** the directory repos, then the community repos. a repo a directory lists is a directory repo, whatever its topics say */
async function unclaimedRepos() {
  const directory = await directoryRepos(list.directories ?? [], claimed);
  const community = await communityRepos(list.community, new Set([...claimed, ...directory.map((d) => d.repo)]));
  return [...directory, ...community];
}

// ---- the claims: is each repo on the list really the company's? (docs/adr/0004)

async function checkClaims(entries) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    console.error('GITHUB_TOKEN is not set. Checking who owns each repo needs the GitHub API; any token works, it only reads public data.');
    process.exit(1);
  }
  const today = new Date().toISOString().slice(0, 10);
  // one page often names several of a company's repos, and it only needs fetching once
  const pageAt = {};
  const all = entries.flatMap((company) => company.repos.map((r) => ({ company, r })));
  const [psl, before, owners, pages] = await Promise.all([
    retry(suffixList),
    previousProofs(args.previous),
    repoOwners(all.map(({ r }) => r.repo), token),
    // a few at a time. each company has its own site, so no site sees more than a request or two
    mapLimit(all, 8, ({ company, r }) => (pageAt[r.proof] ??= readPage(r.proof, company.websites))),
  ]);

  // an entry whose site could be taken for an earlier one waits for a maintainer, whatever its proofs say
  const held = new Map(lookAlikes(entries, psl).filter((c) => !approved(entries.find((e) => e.company === c.company))).map((c) => [c.company, c]));

  const claims = all.map(({ company, r }, i) => {
    const key = r.repo.toLowerCase();
    const page = pages[i];
    const named = pageNames(page, r.repo);
    const site = siteProof(named, new URL(r.proof).hostname.toLowerCase(), before.get(key), today);
    const org = orgProof(r.repo, owners.get(key), company.websites, psl);
    const proof = { ...site, ...(org.org && { org: org.org }), ...(approved(r) && { approved: true }) };
    const gaps = [
      named === false && `${r.proof} ${page.gone ?? 'does not name the repo'}`,
      named === undefined && `${r.proof} could not be read (${page.unread ?? 'too large'})${site.site ? `, so the answer from before ${site.unread} stands for now` : ''}`,
      org.why,
    ].filter(Boolean);
    return { company, r, proof, gaps, ok: backed(proof) && !held.has(company.company) };
  });
  return { claims, held };
}

/** true or false, or undefined when the page couldn't give an answer */
function pageNames(page, repo) {
  if (page.text === undefined) return page.gone ? false : undefined;
  if (namesRepo(page.text, repo)) return true;
  // cut short and no match: it wasn't read to the end, so that's not a no
  return page.cut ? undefined : false;
}

/** prints where every claim stands. returns how many sources are left out of the index */
async function report(claims, held, entries) {
  const rows = [];
  const count = { both: 0, approved: 0, 'one-way': 0, 'left out': 0, held: 0 };
  for (const { company, r, proof, gaps } of claims) {
    const clash = held.get(company.company);
    const kind = clash ? 'held' : !backed(proof) ? 'left out' : proof.site && proof.org ? 'both' : proof.approved ? 'approved' : 'one-way';
    count[kind]++;
    const why = clash ? `${clash.site} looks like ${clash.like.site} (${clash.like.company}). A maintainer has to approve the company` : gaps.join('; ');
    if (why) rows.push(`  ${kind.padEnd(9)} ${r.repo}: ${why}`);
  }
  // a company can be on the list with only the fingerprints its site publishes
  for (const e of entries) {
    const clash = e.index && held.get(e.company);
    if (!clash) continue;
    count.held++;
    rows.push(`  ${'held'.padEnd(9)} ${e.index.url}: ${clash.site} looks like ${clash.like.site} (${clash.like.company}). A maintainer has to approve the company`);
  }
  const text = [
    `${claims.length} repos: ${count.both} proven both ways, ${count.approved} approved by a maintainer, ${count['one-way']} with one-way proof, ${count['left out']} left out, ${count.held} held`,
    ...rows,
  ].join('\n');
  console.error(text);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Skill sources\n\n\`\`\`\n${text}\n\`\`\`\n`);
  return count['left out'] + count.held;
}

/** repo (lowercased) -> what github says about it and its owner. null for a repo that isn't there */
async function repoOwners(repos, token) {
  const out = new Map();
  // a batch per request, so a list of a thousand repos is ten requests, not a thousand
  for (let i = 0; i < repos.length; i += 100) {
    const batch = repos.slice(i, i + 100);
    const body = await retry(async () => {
      const res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
        headers: { authorization: `bearer ${token}`, 'content-type': 'application/json', 'user-agent': AGENT },
        body: JSON.stringify({ query: ownersQuery(batch) }),
      });
      const json = await res.json().catch(() => ({}));
      // a missing repo is a null with a NOT_FOUND error next to it. any other error and the answer can't be used
      const failed = (json.errors ?? []).find((e) => e.type !== 'NOT_FOUND');
      if (!res.ok || !json.data || failed) throw new Error(`github graphql: ${failed?.message ?? json.message ?? res.status}`);
      return json;
    });
    batch.forEach((repo, n) => out.set(repo.toLowerCase(), body.data[`r${n}`]));
  }
  return out;
}

/** repo -> proof in the published index this build replaces. none on the first run, or from an older schema */
async function previousProofs(file) {
  if (!file || !existsSync(file)) return new Map();
  let old;
  try {
    // it comes off a branch, so it gets the same check a user's machine gives it
    old = JSON.parse(openSigned(await readFile(file, 'utf8')));
  } catch (e) {
    console.error(`${file}: not used (${e.message})`);
    return new Map();
  }
  return new Map(old.schema === INDEX_SCHEMA ? old.sources.filter((s) => s.kind === 'company').map((s) => [s.repo, s.proof]) : []);
}

// ---- repos nobody on the list claims (docs/adr/0005)

/**
 * the repos a plugin directory points at. the listing is a json file with a `plugins` list, each with
 * a `source` that may be a git url; anthropic's marketplace.json is the shape. the plugin's author
 * line is the publisher's name, or the account that owns the repo when there is none
 */
async function directoryRepos(directories, claimed) {
  const out = new Map();
  for (const d of directories) {
    const url = `https://raw.githubusercontent.com/${d.repo}/HEAD/${d.file}`;
    const listing = await retry(async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': AGENT } });
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const text = await res.text();
      if (text.length > MAX_LISTING) throw new Error(`${url}: too large`);
      return JSON.parse(text);
    });
    let n = 0;
    for (const p of Array.isArray(listing?.plugins) ? listing.plugins : []) {
      const m = typeof p?.source?.url === 'string' && GITHUB_REPO.exec(p.source.url);
      if (!m) continue;
      const repo = `${m[1]}/${m[2]}`.toLowerCase();
      if (claimed.has(repo) || out.has(repo) || repo === d.repo.toLowerCase()) continue;
      const author = typeof p.author === 'string' ? p.author : p.author?.name;
      out.set(repo, { kind: 'directory', company: shown(author) ?? m[1], repo, state: 'current', proof: { directory: d.repo.toLowerCase() } });
      n++;
    }
    console.error(`${d.repo}: points at ${n} repos`);
  }
  return [...out.values()];
}

/**
 * skill repos by their GitHub topics, most starred first, forks left out. search returns a thousand
 * at most per query, and the floor on stars keeps it well under. an archived repo counts as retired
 */
async function communityRepos(rule, claimed) {
  if (!rule) return [];
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const headers = { 'user-agent': AGENT, accept: 'application/vnd.github+json', ...(token && { authorization: `bearer ${token}` }) };
  const found = new Map();
  const pages = Math.ceil(rule.max_repos / 100);
  for (const topic of rule.topics) {
    for (let page = 1; page <= pages; page++) {
      const q = `topic:${topic} stars:>=${rule.min_stars} fork:false`;
      const json = await retry(async () => {
        const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`, { headers, signal: AbortSignal.timeout(30_000) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !Array.isArray(j.items)) throw new Error(`github search: ${j.message ?? res.status}`);
        return j;
      });
      for (const r of json.items) {
        const repo = String(r.full_name).toLowerCase();
        if (!REPO_NAME.test(repo) || claimed.has(repo) || found.has(repo)) continue;
        found.set(repo, {
          kind: 'community',
          company: shown(r.owner?.login) ?? repo.slice(0, repo.indexOf('/')),
          repo,
          state: r.archived ? 'retired' : 'current',
          proof: {},
          community: { stars: Number(r.stargazers_count) || 0, since: String(r.created_at).slice(0, 10) },
        });
      }
      if (json.items.length < 100) break;
    }
  }
  const all = [...found.values()].sort((a, b) => b.community.stars - a.community.stars);
  console.error(`community: ${all.length} repos with ${rule.min_stars}+ stars under ${rule.topics.join(', ')}, keeping ${Math.min(all.length, rule.max_repos)}`);
  return all.slice(0, rule.max_repos);
}

// ---- one repo

async function repoSkills({ repo, marketplace }, company) {
  const dir = join(args.cache, `${repo.replace('/', '__').toLowerCase()}.git`);
  // GIT_NO_LAZY_FETCH: a missing blob is an error here, not a silent network round trip per file
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1' };
  const git = async (gitArgs, input, encoding = 'utf8') => {
    const opts = { maxBuffer: 512 * 1024 * 1024, timeout: 600_000, env, encoding };
    if (input === undefined) return (await run('git', ['--git-dir', dir, ...gitArgs], opts)).stdout;
    // execFile can't take stdin, so batch commands go through a child we write to
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['--git-dir', dir, ...gitArgs], opts, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      child.stdin.end(input);
    });
  };
  // blobs by id: no history to negotiate, so skip that round trip
  const fetchBlobs = (ids) => retry(() => git(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', ...ids]));

  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
    await git(['init', '-q', '--bare']);
    await git(['config', 'remote.origin.url', `https://github.com/${repo}`]);
    await git(['config', 'remote.origin.promisor', 'true']);
    await git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  }
  await retry(() => git(['fetch', '-q', '--no-tags', '--filter=blob:none', 'origin', `+HEAD:${REF}`]));

  // a company's own repo names the employee who wrote a plugin, so only a marketplace gets sorted by author
  const others = marketplace ? await pluginsByOthers(git, fetchBlobs, repo, company) : [];
  const theirs = (folder) => others.some(([dir]) => folder === dir || folder.startsWith(`${dir}/`));

  const paths = (await git(['log', '--first-parent', '--format=', '--name-only', '--no-renames', REF, '--', ':(icase,glob)**/SKILL.md'])).split('\n');
  const folders = [...new Set(paths.filter((p) => p && !/(?:^|\/)(?:node_modules|\.git)\//.test(p)).map((p) => (posix.dirname(p) === '.' ? '' : posix.dirname(p))))]
    .filter((f) => !theirs(f))
    .sort();

  const out = [];
  for (const folder of folders) {
    const log = (await git(['log', '--first-parent', `-n${MAX_VERSIONS}`, '--format=%H %cs', REF, '--', folder || '.'])).trim().split('\n').filter(Boolean);
    const commits = log.map((l) => l.split(' '));
    const spec = (c) => (folder ? `${c}:${folder}` : `${c}^{tree}`);
    const trees = (await git(['cat-file', '--batch-check'], [...commits.map(([c]) => spec(c)), spec(REF)].join('\n') + '\n')).trim().split('\n');
    const live = trees.at(-1)?.split(' ')[1] === 'tree';

    const seen = new Set();
    const vs = [];
    let latest;
    for (const [i, [, date]] of commits.entries()) {
      const [tree, type] = trees[i].split(' ');
      if (type !== 'tree' || seen.has(tree)) continue;
      seen.add(tree);
      const blobs = await treeBlobs(git, tree);
      const digest = folderDigest(blobs);
      if (vs.some(([d]) => d === digest)) continue; // same files, only modes changed
      vs.push([digest, date]);
      latest ??= blobs;
    }
    if (!latest) continue;
    const md = [...latest].find(([p]) => p.toLowerCase() === 'skill.md')?.[1];
    out.push({ folder, live, vs, latest, md });
  }

  // the only file contents the index needs: each latest SKILL.md, fetched in a few batches
  const texts = await readBlobs(git, fetchBlobs, out.map((s) => s.md).filter(Boolean));
  const found = out.map(({ folder, live, vs, latest, md }) => {
    const text = (md && texts.get(md)) ?? '';
    const sketch = lineSketch(text);
    return {
      path: folder,
      name: plainName(frontMatter(text).fields.get('name') ?? '') || plainName(posix.basename(folder)) || plainName(repo.split('/')[1]),
      live,
      versions: vs,
      files: Object.fromEntries([...latest].map(([p, b]) => [p, b.slice(0, 16)]).sort(([a], [b]) => (a < b ? -1 : 1))),
      lines: encodeSketch(sampleOf(sketch)),
      count: sketch.length,
    };
  });
  return { found, others };
}

/**
 * in a marketplace repo (openai/plugins ships stripe's, figma's, anyone's), the plugin folders whose
 * manifest doesn't name the company. every manifest the repo ever had counts, so a removed plugin's
 * old skills are left out too.
 */
async function pluginsByOthers(git, fetchBlobs, repo, company) {
  const raw = await git(['log', '--first-parent', '--format=', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=AM', REF, '--', ':(glob)**/.*-plugin/plugin.json']);
  const latest = new Map(); // manifest path -> newest blob, since the log is newest first
  for (const line of raw.split('\n')) {
    const tab = line.indexOf('\t');
    if (!line.startsWith(':') || tab < 0) continue;
    const path = line.slice(tab + 1);
    if (!latest.has(path)) latest.set(path, line.slice(0, tab).split(' ')[3]);
  }
  const texts = await readBlobs(git, fetchBlobs, [...latest.values()]);
  const others = new Map();
  for (const [path, blob] of latest) {
    const dir = posix.dirname(posix.dirname(path));
    if (dir === '.' || others.has(dir)) continue; // the repo's own manifest describes the repo itself
    let m;
    try {
      m = JSON.parse(texts.get(blob) ?? '');
    } catch {
      continue;
    }
    const by = authorElse(m, repo, company);
    if (by) others.set(dir, by);
  }
  return [...others].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** who wrote the plugin, unless the manifest names the company: by name, by its site, or by the repo's owner */
function authorElse(m, repo, company) {
  const a = typeof m?.author === 'string' ? { name: m.author } : (m?.author ?? {});
  const names = [a.name, m?.interface?.developerName, typeof m?.publisher === 'string' ? m.publisher : m?.publisher?.name].filter((n) => typeof n === 'string' && n.trim());
  const links = [a.url, typeof a.email === 'string' && a.email.includes('@') ? `https://${a.email.split('@').pop()}` : undefined].filter((u) => typeof u === 'string');
  // in a marketplace, a plugin that doesn't say whose it is isn't vouched for either
  if (!names.length && !links.length) return 'another author';

  const owner = plainName(repo.split('/')[0]);
  const ours = plainName(company.company);
  const isUs = (n) => {
    const p = plainName(n);
    return p === owner || (p.length >= 3 && (p.includes(ours) || ours.includes(p)));
  };
  const ourLink = (u) => onSite(u, company.websites) || new RegExp(`^https://github\\.com/${owner}(?:/|$)`, 'i').test(u);
  if (names.some(isUs) || links.some(ourLink)) return undefined;

  return shown(names[0]) ?? 'another author';
}

/** blob id -> text. fetches what the partial clone doesn't have yet, 500 ids per request */
async function readBlobs(git, fetchBlobs, ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const check = await git(['cat-file', '--batch-check'], `${unique.join('\n')}\n`);
  const missing = check.split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]);
  for (let i = 0; i < missing.length; i += 500) await fetchBlobs(missing.slice(i, i + 500));

  const out = new Map();
  const buf = await git(['cat-file', '--batch'], `${unique.join('\n')}\n`, 'buffer');
  for (let p = 0; p < buf.length; ) {
    const nl = buf.indexOf(10, p);
    const [id, type, size] = buf.subarray(p, nl).toString().split(' ');
    if (type !== 'blob') throw new Error(`blob ${id} is ${type}`);
    out.set(id, buf.subarray(nl + 1, nl + 1 + Number(size)).toString('utf8'));
    p = nl + 1 + Number(size) + 1;
  }
  return out;
}

/** path -> blob id for every file under a tree. submodules are left out: github tarballs leave them out too */
async function treeBlobs(git, tree) {
  const blobs = new Map();
  for (const row of (await git(['ls-tree', '-r', '-z', tree])).split('\0')) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [, type, sha] = row.slice(0, tab).split(' ');
    if (type === 'blob') blobs.set(row.slice(tab + 1), sha);
  }
  return blobs;
}

// ---- a company's own published list (/.well-known/agent-skills/index.json)

async function siteIndex(company, idx) {
  const res = await fetch(idx.url, { redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { 'user-agent': AGENT } });
  // a redirect off the company's own site would let someone else publish its fingerprints
  if (!res.ok || !onSite(res.url, company.websites)) throw new Error(`${idx.url}: ${res.status} ${res.url}`);
  const body = await res.text();
  if (body.length > 2 * 1024 * 1024) throw new Error(`${idx.url}: too large`);
  const digests = {};
  for (const s of JSON.parse(body).skills ?? []) {
    const m = /^sha256:([0-9a-f]{64})$/.exec(String(s?.digest ?? ''));
    if (m) digests[m[1]] = plainName(String(s.name ?? '')).slice(0, 64);
  }
  console.error(`${idx.url}: ${Object.keys(digests).length} fingerprints`);
  return { company: company.company, url: idx.url, digests };
}
