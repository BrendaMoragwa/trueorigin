// data/skills/leads.json: where to look for companies that publish skills and aren't on the list yet.
// a lead is only a place a repo was mentioned. it counts for nothing until the two proofs of
// docs/adr/0004 hold: a verified organization owns the repo, and the company's own site names it.
// nothing here touches the network. the fetching is in scripts/find-skill-sources.mjs.

import { sameSite } from './proof.js';
import { onCodeHost, onSite, type Company, type SourceList } from './sources.js';

/** a page that mentions skill repos: a directory's listing, a curated readme */
export interface LeadPage {
  url: string;
  /** the page keeps its repos in embedded json under this key, as "owner/name" */
  key?: string;
}

/** where on a company's website to look for the page that names a repo */
export interface SiteSearch {
  /** tried in front of the company's domain: "" for the domain itself, "docs." and so on */
  hosts: string[];
  /** files that list a site's pages: llms.txt, sitemap.xml */
  files: string[];
  /** a page is worth reading when its address has one of these words */
  words: string[];
  /** pages read per company, at most */
  max_pages: number;
  /** links followed from a repo's readme, at most */
  max_links: number;
}

export interface Leads {
  about: string;
  lists: LeadPage[];
  site: SiteSearch;
  /**
   * below this share of a repo's files inside skill folders, the skills are a sideline: a product's
   * source tree with a skill or two for the people who work on it. reported, and left for a person
   */
  min_skill_percent: number;
  /** the nightly build reads a listed repo's whole history, so a larger one than this is left for a person too */
  max_files: number;
}

const KEY = /^[A-Za-z_]\w*$/;
const HOST_PREFIX = /^(?:[a-z0-9-]+\.)?$/;
const FILE = /^[\w.-]+(?:\/[\w.-]+)*$/;
const WORD = /^[a-z0-9]+$/;
const REPO = /^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/;

// first path words on github.com that aren't accounts
const NOT_ACCOUNTS = new Set([
  'about', 'apps', 'collections', 'contact', 'customer-stories', 'enterprise', 'events', 'explore', 'features', 'issues', 'join', 'login',
  'marketplace', 'new', 'notifications', 'organizations', 'orgs', 'pricing', 'pulls', 'readme', 'resources', 'search', 'security',
  'settings', 'signup', 'site', 'solutions', 'sponsors', 'team', 'topics', 'trending', 'user-attachments', 'users',
]);

const whole = (n: unknown, min: number, max: number): boolean => Number.isInteger(n) && (n as number) >= min && (n as number) <= max;

/** every problem in the file, so one run fixes them all. empty = good */
export function leadProblems(json: unknown): string[] {
  const { lists, site, min_skill_percent, max_files } = (json ?? {}) as Partial<Leads>;
  const problems: string[] = [];
  if (!Array.isArray(lists) || !lists.length) problems.push('"lists" must be a non-empty list');
  else {
    for (const l of lists as Partial<LeadPage>[]) {
      const what = `lists: ${String(l?.url)}`;
      if (typeof l?.url !== 'string' || !URL.canParse(l.url) || !l.url.startsWith('https://')) problems.push(`${what}: "url" must be an https address`);
      if (l?.key !== undefined && !(typeof l.key === 'string' && KEY.test(l.key))) problems.push(`${what}: "key" must be a plain json key`);
    }
  }
  const s = (site ?? {}) as Partial<SiteSearch>;
  const each = (v: unknown, ok: RegExp): boolean => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && ok.test(x));
  if (!each(s.hosts, HOST_PREFIX)) problems.push('site: "hosts" must be a list like ["", "docs."]');
  if (!each(s.files, FILE) || s.files!.some((f) => f.split('/').includes('..'))) problems.push('site: "files" must be a list of paths like "llms.txt"');
  if (!each(s.words, WORD)) problems.push('site: "words" must be a list of lowercase words');
  if (!whole(s.max_pages, 1, 200)) problems.push('site: "max_pages" must be between 1 and 200');
  if (!whole(s.max_links, 1, 50)) problems.push('site: "max_links" must be between 1 and 50');
  if (!whole(min_skill_percent, 0, 100)) problems.push('"min_skill_percent" must be between 0 and 100');
  if (!whole(max_files, 1, 1_000_000)) problems.push('"max_files" must be a whole number of 1 or more');
  return problems;
}

/** the repos a page mentions, lowercased, in the order it mentions them */
export function reposIn(page: string, key?: string): string[] {
  // links inside embedded json are written with \/ and the quotes around them with \"
  const text = page.replaceAll('\\/', '/').replaceAll('\\"', '"');
  const found = new Set<string>();
  const add = (owner: string, name: string): void => {
    // "see github.com/acme/skills." ends a sentence, and a clone address ends in .git
    const repo = `${owner}/${name.replace(/\.+$/, '').replace(/\.git$/i, '')}`.toLowerCase();
    if (REPO.test(repo) && !NOT_ACCOUNTS.has(owner.toLowerCase())) found.add(repo);
  };
  // gist.github.com and raw.githubusercontent.com are other sites
  for (const m of text.matchAll(/(?<![\w-]\.|[\w-])(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g)) add(m[1]!, m[2]!);
  if (key) for (const m of text.matchAll(new RegExp(`"${key}"\\s*:\\s*"([A-Za-z0-9-]+)/([A-Za-z0-9._-]+)"`, 'g'))) add(m[1]!, m[2]!);
  return [...found];
}

/**
 * the https links in a page, a readme, an llms.txt or a sitemap that could be a company's proof page:
 * on its own sites, not on GitHub itself, and without the query string, since a page that repeats
 * its address back would name any repo the address names
 */
export function linksOn(text: string, websites: readonly string[]): string[] {
  const out = new Set<string>();
  for (const [raw] of text.replaceAll('\\/', '/').matchAll(/https:\/\/[^\s"'<>()[\]{}\\^`|]+/g)) {
    const link = raw.replace(/&amp;/g, '&').replace(/[.,;:!?*_]+$/, '');
    if (!onSite(link, websites) || onCodeHost(link)) continue;
    const u = new URL(link);
    u.hash = '';
    u.search = '';
    out.add(u.href);
  }
  return [...out];
}

// a sitemap lists downloads and images too, and /.well-known/ holds files for programs. a proof
// page is one a person can open and read
const NOT_A_PAGE = /^\/\.well-known\/|\.(?!html?$|mdx?$|txt$)[a-z0-9]{2,5}$/i;

/** where a site publishes the fingerprints of its own skills */
export const SITE_INDEX = '.well-known/agent-skills/index.json';

/** the file is a list of skills with a sha256 each, which is what the index build reads from it */
export function listsDigests(body: string): boolean {
  try {
    const skills = (JSON.parse(body) as { skills?: unknown })?.skills;
    return Array.isArray(skills) && skills.some((s) => /^sha256:[0-9a-f]{64}$/.test(String((s as { digest?: unknown })?.digest ?? '')));
  } catch {
    return false;
  }
}

/**
 * the links most likely to be the page about the company's skills: the ones with a lead word in
 * their path, most words first, then the shorter path (an overview comes before its sub-pages)
 */
export function worthReading(links: readonly string[], words: readonly string[], max: number): string[] {
  const scored: { link: string; hits: number; size: number }[] = [];
  for (const link of links) {
    const path = new URL(link).pathname;
    if (NOT_A_PAGE.test(path)) continue;
    const parts = new Set(path.toLowerCase().split(/[^a-z0-9]+/));
    const hits = words.filter((w) => parts.has(w) || parts.has(`${w}s`)).length;
    if (hits) scored.push({ link, hits, size: path.length });
  }
  return scored
    .sort((a, b) => b.hits - a.hits || a.size - b.size)
    .slice(0, max)
    .map((s) => s.link);
}

/** what a repo's file list says about it: how many skills, and how much of the repo they are */
export interface RepoShape {
  files: number;
  skills: number;
  /** share of the files that sit in a skill's folder, 0 to 100 */
  percent: number;
}

export function repoShape(paths: readonly string[]): RepoShape {
  // a SKILL.md at the top makes the whole repo one skill
  const folders = new Set(paths.filter((p) => /(?:^|\/)skill\.md$/i.test(p)).map((p) => p.slice(0, p.lastIndexOf('/') + 1)));
  const inside = folders.has('') ? paths.length : paths.filter((p) => under(p, folders)).length;
  return { files: paths.length, skills: folders.size, percent: paths.length ? Math.floor((inside / paths.length) * 100) : 0 };
}

/** some folder above the file is a skill's. checked a folder at a time, so a thousand skills cost no more than one */
function under(path: string, folders: ReadonlySet<string>): boolean {
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) if (folders.has(path.slice(0, i + 1))) return true;
  return false;
}

/** repos with both proofs, and the website the owner's organization is verified for */
export interface Proven {
  company: string;
  site: string;
  repos: { repo: string; proof: string }[];
}

/**
 * the list with proven repos added: under the company that already has the site, or as a new
 * company. the name is the one part no machine checks, so a name the list already uses for
 * another site is skipped and left for a person.
 */
export function withSources(list: SourceList, proven: readonly Proven[]): { list: SourceList; added: string[]; skipped: string[] } {
  const entries: Company[] = list.entries.map((e) => ({ ...e, repos: [...e.repos] }));
  const claimed = new Set(entries.flatMap((e) => e.repos.map((r) => r.repo.toLowerCase())));
  const added: string[] = [];
  const skipped: string[] = [];
  for (const p of proven) {
    const fresh = p.repos.filter((r) => !claimed.has(r.repo.toLowerCase()));
    if (!fresh.length) continue;
    let home = entries.find((e) => sameSite(p.site, e.websites));
    if (!home) {
      if (entries.some((e) => e.company.toLowerCase() === p.company.toLowerCase())) {
        skipped.push(`${p.company} (${p.site}): the list already has a company by that name on another site`);
        continue;
      }
      home = { company: p.company, websites: [p.site], repos: [], index: null };
      entries.push(home);
    }
    for (const r of fresh) {
      // the list only takes a proof page on a site it names for the company
      if (!onSite(r.proof, home.websites)) {
        skipped.push(`${r.repo}: ${r.proof} is not on ${home.websites.join(' or ')}`);
        continue;
      }
      home.repos.push({ repo: r.repo, state: 'current', proof: r.proof });
      claimed.add(r.repo.toLowerCase());
      added.push(r.repo);
    }
  }
  // a new company whose every repo was skipped has nothing to list
  return { list: { ...list, entries: entries.filter((e) => e.repos.length || e.index) }, added, skipped };
}
