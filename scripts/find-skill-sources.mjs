#!/usr/bin/env node
// looks for companies that publish skills and aren't on the list yet (data/skills/verified-sources.json).
// reads the pages named in data/skills/leads.json for repos, then asks about each one what the nightly
// build asks about a claim (docs/adr/0004): is the owner a GitHub organization verified for a website,
// and does a page on that website name the repo. a repo is only offered when both hold, it has a
// skill in it and it hasn't moved, and only --write adds it. the diff is the review: a company's name is the one part no
// machine checks, so read the new names before committing.
// plenty of companies never verified their GitHub organization. for those the site's page still has to
// name the repo, and something other than the account itself has to say the site is the company's:
// the list already names it, our own site check finds an established package from the same account
// that lists it, or a maintainer passes --site. the index shows these with one-way proof.
// needs git and `npm run build` first. GITHUB_TOKEN is optional: without one GitHub answers 60 lookups
// an hour. the answers are kept in the cache, so the next run picks up where this one stopped.
//
//   node scripts/find-skill-sources.mjs [--sources data/skills/verified-sources.json] [--leads data/skills/leads.json]
//        [--cache .cache/skill-leads] [--owner name]... [--repo owner/name]... [--site example.com] [--package npm:name] [--write]

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { mapLimit } from '../dist/core/limit.js';
import { isOfficial } from '../dist/core/policy.js';
import { createTrueOrigin } from '../dist/index.js';
import { leadProblems, linksOn, listsDigests, repoShape, reposIn, SITE_INDEX, withSources, worthReading } from '../dist/skills/leads.js';
import { hostOf, lookAlikes, namesRepo, orgProof } from '../dist/skills/proof.js';
import { approved, onSite, sourceProblems } from '../dist/skills/sources.js';
import { AGENT, firstLine, readPage, retry, shown, suffixList } from './lib/web.mjs';

const run = promisify(execFile);
const { values: args } = parseArgs({
  options: {
    sources: { type: 'string', default: 'data/skills/verified-sources.json' },
    leads: { type: 'string', default: 'data/skills/leads.json' },
    cache: { type: 'string', default: '.cache/skill-leads' },
    // only these accounts, for a closer look at one company
    owner: { type: 'string', multiple: true },
    // a repo somebody suggested, checked like one a lead page mentions
    repo: { type: 'string', multiple: true },
    // the maintainer's word that this is the company's website, for the accounts named with --owner or --repo
    site: { type: 'string' },
    // a package of the company's, when the site isn't named after one: the site check compares the site with it
    package: { type: 'string' },
    // add what was proven to --sources
    write: { type: 'boolean', default: false },
  },
});

// an organization's profile rarely changes. after this many days it is asked about again
const OWNER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
// a site map can be a list of site maps. this many of those are opened
const MAX_SITEMAPS = 5;
// a company's site is being searched, not checked, so a slow page is skipped sooner than in the build
const PAGE_TIMEOUT = 15_000;
const README = ['README.md', 'readme.md'];
const REF = 'refs/trueorigin/head';
const NOT_AN_ORG = 'the owner is a personal account, which GitHub does not verify';
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

if (args.site !== undefined && !(DOMAIN.test(args.site) && (args.owner?.length || args.repo?.length))) {
  console.error('--site takes a domain like example.com, and goes with --owner or --repo: it speaks for those accounts only');
  process.exit(1);
}

const list = JSON.parse(await readFile(args.sources, 'utf8'));
const leads = JSON.parse(await readFile(args.leads, 'utf8'));
for (const [file, problems] of [[args.sources, sourceProblems(list)], [args.leads, leadProblems(leads)]]) {
  if (!problems.length) continue;
  console.error(`${file} has problems:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const claimed = new Set(list.entries.flatMap((c) => c.repos.map((r) => r.repo.toLowerCase())));
const only = new Set((args.owner ?? []).map((o) => o.toLowerCase()));
const pages = new Map(); // address -> what readPage said, so a page many repos link to is read once
// our own checker, for the question "is this site the official site of something established".
// it keeps its usual cache, so a second run doesn't spend GitHub lookups on the same sites
const checker = createTrueOrigin({ githubToken: token });

// ---- the leads: every repo a lead page mentions that the list doesn't have

const byOwner = new Map();
const lead = (repo) => {
  const login = repo.slice(0, repo.indexOf('/'));
  if (!only.size || only.has(login)) byOwner.set(login, (byOwner.get(login) ?? new Set()).add(repo));
};
// read through the same pattern as a page, so a suggested repo is held to the same shape
const asked = reposIn((args.repo ?? []).map((r) => `github.com/${r}`).join(' '));
if (asked.length !== (args.repo ?? []).length) {
  console.error('--repo takes owner/name');
  process.exit(1);
}
// with --repo the lead pages are left alone: the question is about those repos
for (const { url, key } of asked.length ? [] : leads.lists) {
  const repos = reposIn(await retry(() => leadPage(url)), key);
  const fresh = repos.filter((r) => !claimed.has(r));
  fresh.forEach(lead);
  console.error(`${url}: ${repos.length} repos, ${fresh.length} not on the list`);
}
for (const repo of asked) {
  if (claimed.has(repo)) console.error(`${repo}: already on the list`);
  else lead(repo);
}

const psl = await retry(suffixList);
const orgs = await lookUp([...byOwner.keys()]);
const found = await mapLimit([...byOwner.keys()], 4, (login) =>
  examine(login).catch((e) => ({ login, rows: [...byOwner.get(login)].map((repo) => ({ repo, kind: 'nothing', why: `could not be checked (${firstLine(e)})` })) })),
);

// ---- what to offer

const proven = found
  .map((f) => ({ company: f.company, site: f.site, repos: f.rows.filter((r) => r.kind === 'ready').map(({ repo, proof }) => ({ repo, proof })) }))
  .filter((p) => p.repos.length);
// a site that could be taken for one already listed waits for a maintainer in the build, so it isn't offered here
const clashes = lookAlikes(withSources(list, proven).list.entries, psl).filter((c) => !approved(list.entries.find((e) => e.company === c.company) ?? {}));
const held = new Map(clashes.map((c) => [c.company, c]));
const { list: next, added, skipped } = withSources(list, proven.filter((p) => !held.has(p.company)));

const text = report();
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Skill sources found\n\n\`\`\`\n${text}\n\`\`\`\n`);

if (args.write && added.length) {
  const problems = sourceProblems(next);
  if (problems.length) {
    console.error(`not written, the result has problems:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  await writeFile(args.sources, `${JSON.stringify(next, null, 2)}\n`);
  console.error(`\nadded ${added.length} repos to ${args.sources}. Read the company names in the diff before committing.`);
}

function report() {
  const size = (r) => `${r.skills} ${r.skills === 1 ? 'skill' : 'skills'}, ${r.percent}% of ${r.files} files`;
  const indexes = found.filter((f) => f.index);
  const facts = (f) => `${f.company} (${[f.site, f.org && `on GitHub since ${f.org.since}`, f.org && `${f.org.followers} followers`].filter(Boolean).join(', ')})`;
  const section = (title, kind, line) => {
    const of = { ready: (r) => !r.backing && added.includes(r.repo), 'site-only': (r) => r.kind === 'ready' && r.backing && added.includes(r.repo) }[kind] ?? ((r) => r.kind === kind);
    const rows = found.flatMap((f) => f.rows.filter(of).map((r) => `  ${line(r, f)}`));
    return rows.length ? [`\n${title} (${rows.length})`, ...rows] : [];
  };
  const unchecked = found.filter((f) => f.rows.every((r) => r.kind === 'unchecked'));
  return [
    `${byOwner.size} accounts with ${[...byOwner.values()].reduce((n, s) => n + s.size, 0)} repos that are not on the list`,
    ...section(`Both proofs hold${args.write ? ', added' : ', add with --write'}`, 'ready', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}  ${size(r)}  ${r.proof}`),
    ...section(`The site names the repo and the owner is not a verified organization, but the site is known to be the company's. One-way proof${args.write ? ', added' : ', add with --write'}`, 'site-only', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}  ${size(r)}  ${r.proof}  (${r.backing})`),
    ...(held.size ? [`\nProven, but the website looks like one already listed. A maintainer has to add these by hand (${held.size})`, ...[...held.values()].map((c) => `  ${c.company}: ${c.site} looks like ${c.like.site} (${c.like.company})`)] : []),
    ...(skipped.length ? [`\nProven, not added (${skipped.length})`, ...skipped.map((s) => `  ${s}`)] : []),
    ...section('Verified organization, but no page on its site was found that names the repo', 'org-only', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}`),
    ...section('A page names the repo, but the owner is not verified for that site and nothing else says the site is the company\'s. If it is, name it with --site', 'person', (r, f) => `${r.repo.padEnd(44)} ${r.proof}  (${r.why})`),
    ...section(`Proven, but skills are a sideline of the repo (under ${leads.min_skill_percent}% of its files). Add it by hand if they matter`, 'sideline', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}  ${size(r)}  ${r.proof}`),
    ...section(`Proven, but the repo is large (over ${leads.max_files} files). Add it by hand if the nightly build can afford it`, 'large', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}  ${size(r)}  ${r.proof}`),
    ...section('Proven, but the repo has moved. Its new address is the one to list', 'moved', (r) => `${r.repo.padEnd(44)} now ${r.to}`),
    ...section('Proven, but the repo has no SKILL.md', 'empty', (r, f) => `${r.repo.padEnd(44)} ${facts(f)}`),
    ...section('Nothing to go on', 'nothing', (r) => `${r.repo.padEnd(44)} ${r.why}`),
    ...(indexes.length ? [`\nA verified organization's site publishes fingerprints of its own skills. A maintainer can add it as the company's "index" (${indexes.length})`, ...indexes.map((f) => `  ${f.company.padEnd(44)} ${f.index}`)] : []),
    ...(unchecked.length
      ? [`\nNot looked up yet: ${unchecked.length} accounts. ${token ? 'GitHub stopped answering.' : 'GitHub answers 60 lookups an hour without a token.'} Run this again later${token ? '' : ', or set GITHUB_TOKEN'}:`, `  ${unchecked.map((f) => f.login).join(' ')}`]
      : []),
  ].join('\n');
}

// ---- one account

async function examine(login) {
  const repos = [...byOwner.get(login)];
  if (!orgs.has(login)) return { login, rows: repos.map((repo) => ({ repo, kind: 'unchecked' })) };
  const org = orgs.get(login);
  // another repo of an account the list already has belongs under that company, on the sites the list names
  const listed = list.entries.find((e) => e.repos.some((r) => r.repo.toLowerCase().startsWith(`${login}/`)));
  const profile = hostOf(org?.site);
  const own = profile && psl.registrable(profile);
  // GitHub's badge covers the whole domain. without it only the host on the profile is taken, so that
  // firebase.google.com doesn't turn into all of google.com
  const websites = listed?.websites ?? (args.site ? [args.site] : !own ? [] : org.verified ? [own] : [profile.replace(/^www\./, '')]);
  const company = listed?.company ?? shown(org?.name) ?? login;
  const about = { login, org, company, site: websites[0] };
  if (!websites.length) {
    const why = org ? 'the organization shows no website of its own' : NOT_AN_ORG;
    return { ...about, rows: repos.map((repo) => ({ repo, kind: 'nothing', why })) };
  }

  // the build's own rule, on what the profile says. it asks GitHub again every night
  const owner = (repo) => ({ nameWithOwner: repo, owner: { __typename: 'Organization', isVerified: org.verified, websiteUrl: org.site } });
  const verified = org ? orgProof(repos[0], owner(repos[0]), websites, psl) : { why: NOT_AN_ORG };

  // the page a repo's own readme sends people to is the likeliest one to name it
  const named = new Map();
  await mapLimit(repos, 3, async (repo) => {
    const links = linksOn((await readme(repo)) ?? '', websites);
    const first = worthReading(links, leads.site.words, links.length);
    for (const link of [...first, ...links.filter((l) => !first.includes(l))].slice(0, leads.site.max_links)) {
      if (!(await names(link, repo, websites))) continue;
      named.set(repo, link);
      break;
    }
  });
  // then the pages the site itself lists. read once, for every repo still without one
  const left = () => repos.filter((r) => !named.has(r));
  if (left().length) {
    for (const link of await sitePages(websites, profile)) {
      for (const repo of left()) if (await names(link, repo, websites)) named.set(repo, link);
      if (!left().length) break;
    }
  }

  // without the badge, somebody other than the account has to say the site is the company's
  const backing = verified.org || !named.size ? undefined : await siteBacking(login, websites[0], listed);
  const rows = await mapLimit(repos, 3, async (repo) => {
    const proof = named.get(repo);
    if (!proof) return verified.org ? { repo, kind: 'org-only' } : { repo, kind: 'nothing', why: `${verified.why}, and no page on ${websites[0]} names it` };
    if (!verified.org && !backing) return { repo, kind: 'person', proof, why: verified.why };
    try {
      // github still opens a moved repo's old address, and the build takes a repo that moved for somebody else's
      const to = await movedTo(repo);
      if (to) return { repo, kind: 'moved', to };
      const shape = repoShape(await files(repo));
      const kind = !shape.skills ? 'empty' : shape.percent < leads.min_skill_percent ? 'sideline' : shape.files > leads.max_files ? 'large' : 'ready';
      return { repo, proof, ...shape, kind, ...(backing && { backing }) };
    } catch (e) {
      return { repo, kind: 'nothing', why: `the repo could not be read (${firstLine(e)})` };
    }
  });
  // only a verified organization's site is taken at its word about its own fingerprints
  const index = verified.org && !listed?.index ? await siteIndex(websites, profile) : undefined;
  return { ...about, rows, ...(index && { index }) };
}

/**
 * who says the site is this account's company, when GitHub's badge doesn't: the list, a maintainer,
 * or our own site check. that check finds the established package named like the site and the repos
 * that list the site as theirs, so it holds when one of those repos is this account's. a link placed
 * on a company's site by a stranger fails here: the stranger's account has no such package.
 */
async function siteBacking(login, site, listed) {
  if (listed) return 'the list already names this site for the company';
  const verdict = await checker.verify(`https://${site}`, args.package ? { for: args.package } : {}).catch(() => undefined);
  const lists = verdict && isOfficial(verdict.verdict) ? verdict.evidence.filter((e) => e.check === 'listed' && e.result === 'pass').flatMap((e) => reposIn(e.detail)) : [];
  for (const repo of lists) {
    // a package's metadata can still carry the account's earlier name
    const now = (await movedTo(repo).catch(() => undefined)) ?? repo;
    if (now.startsWith(`${login}/`)) return `our site check: ${verdict.summary} ${repo} lists it`;
  }
  // a site that is official for some package, with no repo of this account behind it, is not enough
  // alone: anyone can put a famous site on their profile. it takes a maintainer's --site as well
  return args.site ? `named with --site${lists.length || (verdict && isOfficial(verdict.verdict)) ? `. our site check: ${verdict.summary}` : ''}` : undefined;
}

// ---- GitHub: who owns an account

/** login -> its organization profile, or null for a personal account. an account that couldn't be asked about is left out */
async function lookUp(logins) {
  const file = join(args.cache, 'owners.json');
  const cache = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : {};
  const current = (c) => c && Date.now() - Date.parse(c.at) < OWNER_DAYS * DAY_MS;
  let limited = false;
  let asked = 0;
  await mapLimit(logins, 8, async (login) => {
    if (current(cache[login]) || limited) return;
    const org = await retry(() => organization(login));
    if (org === undefined) limited = true;
    else {
      cache[login] = { at: new Date().toISOString(), org };
      asked++;
    }
  });
  await mkdir(args.cache, { recursive: true });
  await writeFile(file, JSON.stringify(cache, null, 1));
  const out = new Map(logins.filter((l) => current(cache[l])).map((l) => [l, cache[l].org]));
  console.error(`${logins.length} accounts: asked GitHub about ${asked}, ${out.size - asked} from the cache, ${logins.length - out.size} not looked up`);
  return out;
}

/** undefined when GitHub's limit is used up */
async function organization(login) {
  const res = await fetch(`https://api.github.com/orgs/${login}`, {
    signal: AbortSignal.timeout(30_000),
    headers: { 'user-agent': AGENT, accept: 'application/vnd.github+json', ...(token && { authorization: `bearer ${token}` }) },
  });
  if (res.status === 404) return null;
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') return undefined;
  if (!res.ok) throw new Error(`github: ${res.status} for ${login}`);
  const o = await res.json();
  return { name: o.name ?? null, site: o.blog || null, verified: o.is_verified === true, since: String(o.created_at).slice(0, 4), followers: Number(o.followers) || 0 };
}

// ---- pages

async function leadPage(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': AGENT } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

/** a repo's readme, without the GitHub API. undefined when it has none under the usual names */
async function readme(repo) {
  for (const name of README) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${name}`, { signal: AbortSignal.timeout(PAGE_TIMEOUT), headers: { 'user-agent': AGENT } });
      if (res.ok) return await res.text();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function page(url, websites) {
  if (!pages.has(url)) pages.set(url, readPage(url, websites, PAGE_TIMEOUT));
  return pages.get(url);
}

async function names(url, repo, websites) {
  // an address with the repo in it proves nothing: plenty of pages print their own address
  if (namesRepo(decodeURI(url), repo)) return false;
  const { text } = await page(url, websites);
  return text !== undefined && namesRepo(text, repo);
}

/** the company's hosts worth asking: the one on its profile, then the usual ones in front of its domain */
function hostsOf(websites, profile) {
  // with --site the profile may point somewhere else, and that is not where to look
  const first = profile && onSite(`https://${profile}`, websites) ? [profile] : [];
  return [...new Set([...first, ...websites.flatMap((w) => leads.site.hosts.map((h) => h + w))])];
}

/** the address of the fingerprints the site publishes for its own skills, if it does */
async function siteIndex(websites, profile) {
  for (const host of hostsOf(websites, profile)) {
    const url = `https://${host}/${SITE_INDEX}`;
    const { text } = await page(url, websites);
    if (text !== undefined && listsDigests(text)) return url;
  }
  return undefined;
}

/** the pages a company's site lists that look like they are about skills, likeliest first */
async function sitePages(websites, profile) {
  const listings = hostsOf(websites, profile).flatMap((h) => leads.site.files.map((f) => `https://${h}/${f}`));
  const links = new Set();
  const read = [];
  const isMap = (l) => new URL(l).pathname.toLowerCase().endsWith('.xml');
  await mapLimit(listings, 4, async (url) => {
    const { text } = await page(url, websites);
    if (text === undefined) return;
    const inside = linksOn(text, websites);
    if (!isMap(url)) read.push(url);
    for (const nested of inside.filter(isMap).slice(0, MAX_SITEMAPS)) {
      const more = (await page(nested, websites)).text;
      if (more !== undefined) inside.push(...linksOn(more, websites));
    }
    for (const l of inside) links.add(l);
  });
  // an llms.txt can name the repo itself. it goes last: a page written for people is the better proof
  return [...worthReading([...links], leads.site.words, leads.site.max_pages), ...read];
}

// ---- the repo

/** where the repo lives now, when that isn't the address we have. asks the website, not the api */
async function movedTo(repo) {
  const res = await retry(() => fetch(`https://github.com/${repo}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(PAGE_TIMEOUT), headers: { 'user-agent': AGENT } }));
  if (res.status === 404) throw new Error('GitHub has no such repo');
  const to = res.status >= 300 && res.status < 400 ? new URL(res.headers.get('location') ?? '', 'https://github.com').pathname.slice(1).toLowerCase() : repo;
  return to === repo ? undefined : to;
}

/** the path of every file on the repo's default branch. names only, no contents */
async function files(repo) {
  const dir = join(args.cache, 'git', `${repo.replace('/', '__')}.git`);
  const git = async (gitArgs) =>
    (await run('git', ['--git-dir', dir, ...gitArgs], { maxBuffer: 256 * 1024 * 1024, timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' } })).stdout;
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
    await git(['init', '-q', '--bare']);
  }
  // set every time: on windows a scanner can hold the new config file for a moment, and a run that
  // died there would otherwise leave a clone with no remote
  for (const [key, value] of [['url', `https://github.com/${repo}`], ['promisor', 'true'], ['partialclonefilter', 'blob:none']]) await retry(() => git(['config', `remote.origin.${key}`, value]));
  await retry(() => git(['fetch', '-q', '--depth', '1', '--no-tags', '--filter=blob:none', 'origin', `+HEAD:${REF}`]));
  return (await git(['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', REF])).split('\n').filter(Boolean);
}
