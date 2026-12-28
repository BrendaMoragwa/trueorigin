#!/usr/bin/env node
// builds skills-index.json in two steps. first it checks every claim on the list: does the company's
// page still name the repo, and is the repo's owner a GitHub organization verified for the company's
// site (docs/adr/0004). then it fingerprints every version of every skill in the repos that passed,
// read from git history without downloading file contents (a blob:none partial clone).
// runs nightly in ci (.github/workflows/skill-index.yml). needs git, `npm run build` first, and
// GITHUB_TOKEN: any token will do, it only reads public data.
//
//   node scripts/build-skill-index.mjs [--sources data/skills/verified-sources.json] [--out skills-index.json]
//        [--cache .cache/skill-index] [--previous yesterdays-skills-index.signed] [--proof-only]

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { SuffixList } from '../dist/core/domain.js';
import { mapLimit } from '../dist/core/limit.js';
import { encodeSketch, folderDigest, lineSketch, sampleOf } from '../dist/skills/fingerprint.js';
import { frontMatter } from '../dist/skills/frontmatter.js';
import { AUTHOR, INDEX_SCHEMA, plainName } from '../dist/skills/official.js';
import { backed, lookAlikes, namesRepo, orgProof, ownersQuery, siteProof } from '../dist/skills/proof.js';
import { openSigned } from '../dist/skills/signature.js';
import { approved, onSite, sourceProblems } from '../dist/skills/sources.js';

const run = promisify(execFile);
const { values: args } = parseArgs({
  options: {
    sources: { type: 'string', default: 'data/skills/verified-sources.json' },
    out: { type: 'string', default: 'skills-index.json' },
    cache: { type: 'string', default: '.cache/skill-index' },
    // yesterday's index: the last answer for a proof page that can't be read tonight
    previous: { type: 'string' },
    // check the claims and stop. exits 1 if any has no proof: this is what a pull request to the list runs
    'proof-only': { type: 'boolean', default: false },
  },
});

// enough history for any real skill; a folder changed more often than this keeps its newest versions
const MAX_VERSIONS = 400;
const REF = 'refs/trueorigin/head';
const AGENT = 'trueorigin-skill-index';
const PSL = 'https://publicsuffix.org/list/public_suffix_list.dat';
// a docs page is a few hundred KB. the largest proof page on the list today is a little over 3 MB
const MAX_PAGE = 16 * 1024 * 1024;
// repos fetched at the same time. git and the network do the work, so more than this mostly adds retries
const CLONES = 4;

const list = JSON.parse(await readFile(args.sources, 'utf8'));
const problems = sourceProblems(list);
if (problems.length) {
  console.error(`${args.sources} has problems:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

const { claims, held } = await checkClaims(list.entries);
const unproven = await report(claims, held, list.entries);
if (args['proof-only']) process.exit(unproven ? 1 : 0);

const sources = [];
const skills = [];
const sites = [];
let versions = 0;

// each repo has its own clone, so a few can be read at once. the index keeps the list's order
const official = claims.filter((c) => c.ok);
const read = await mapLimit(official, CLONES, ({ company, r }) => repoSkills(r, company));
for (const [i, { company, r, proof }] of official.entries()) {
  const { found, others } = read[i];
  const source = sources.push({ company: company.company, repo: r.repo.toLowerCase(), state: r.state, proof, ...(others.length && { others }) }) - 1;
  for (const s of found) skills.push({ source, ...s });
  versions += found.reduce((n, s) => n + s.versions.length, 0);
  console.error(`${r.repo}: ${found.length} skills${others.length ? `, left out ${others.length} plugins by others (${others.map(([, by]) => by).join(', ')})` : ''}`);
}
for (const company of list.entries) {
  if (company.index && !held.has(company.company)) sites.push(await siteIndex(company, company.index));
}

const index = { schema: INDEX_SCHEMA, built: new Date().toISOString(), sources, skills, sites };
const json = `${JSON.stringify(index)}\n`;
await writeFile(args.out, json);
console.error(`${sources.length} repos, ${skills.length} skills, ${versions} versions, ${sites.length} sites, ${(json.length / 1024).toFixed(0)} KiB -> ${args.out}`);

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

/** the page's text, or why there is none: `gone` is a definite no, `unread` means we couldn't find out */
async function readPage(url, websites) {
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000), headers: { 'user-agent': AGENT, accept: 'text/html,*/*;q=0.8' } });
  } catch (e) {
    return { unread: e.cause?.code ?? e.name };
  }
  // a page that moved off the company's site no longer speaks for the company
  if (!onSite(res.url, websites)) return { gone: `now redirects to ${new URL(res.url).hostname}` };
  if (res.status === 404 || res.status === 410) return { gone: `returns ${res.status}` };
  if (!res.ok) return { unread: `status ${res.status}` };
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      chunks.push(chunk);
      if ((size += chunk.length) > MAX_PAGE) break;
    }
  } catch (e) {
    return { unread: e.cause?.code ?? e.name };
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut: size > MAX_PAGE };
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

async function suffixList() {
  const res = await fetch(PSL, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': AGENT } });
  if (!res.ok) throw new Error(`publicsuffix.org returned ${res.status}`);
  return SuffixList.parse(await res.text());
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
  return new Map(old.schema === INDEX_SCHEMA ? old.sources.map((s) => [s.repo, s.proof]) : []);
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

  const shown = (names[0] ?? '').normalize('NFKD').replace(/[^A-Za-z0-9 .,&'()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return AUTHOR.test(shown) ? shown : 'another author';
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

async function retry(fn, waits = [2000, 8000]) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= waits.length) throw e;
      console.error(`retrying after: ${String(e.stderr ?? e.message).trim().split('\n')[0]}`);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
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
