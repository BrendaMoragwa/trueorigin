// the machine checks behind an official source (docs/adr/0004): the company's website names the
// repo, and the repo's owner is a GitHub organization verified for the company's domain.
// nothing here touches the network. the fetching is in scripts/build-skill-index.mjs.

import { siteNames, skeleton, type SuffixList } from '../core/domain.js';
import { editDistance, MIN_EDIT_LENGTH } from '../core/similarity.js';
import type { SourceProof } from '../core/types.js';
import type { Company } from './sources.js';

/** how long a proof page may stay unreadable before its last answer stops counting */
export const GRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** at least one machine check holds. an approval on its own is not enough: it can't go stale */
export const backed = (p: SourceProof): boolean => Boolean(p.site || p.org);

/** the page links to the repo, or names it the way an install command does (npx skills add owner/repo) */
export function namesRepo(page: string, repo: string): boolean {
  const name = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // a longer name on either side is another repo: owner/repo-pro, other/owner/repo, @owner/repo on npm
  const found = new RegExp(`(?:github\\.com/|(?<![\\w./@-]))${name}(?:\\.git)?(?![\\w-]|\\.[\\w-])`, 'i');
  // links inside a page's embedded json are written with \/
  return found.test(page.replaceAll('\\/', '/'));
}

/**
 * tonight's site proof. `named` is undefined when the page couldn't be read at all, and then the
 * last answer stands for GRACE_DAYS, so one bad night doesn't drop a company.
 */
export function siteProof(named: boolean | undefined, host: string, before: SourceProof | undefined, today: string): Pick<SourceProof, 'site' | 'unread'> {
  if (named !== undefined) return named ? { site: host } : {};
  if (!before?.site) return {};
  const since = before.unread ?? today;
  return Date.parse(today) - Date.parse(since) <= GRACE_DAYS * DAY_MS ? { site: before.site, unread: since } : {};
}

/** what GitHub says about a repo and its owner. see ownersQuery */
export interface RepoOwner {
  nameWithOwner: string;
  owner: { __typename: string; isVerified?: boolean; websiteUrl?: string | null };
}

const OWNER_FIELDS = 'nameWithOwner owner { __typename ... on Organization { isVerified websiteUrl } }';

/** one graphql request for many repos, answered under r0, r1, ... names are owner/name, checked by sourceProblems */
export function ownersQuery(repos: readonly string[]): string {
  const one = (repo: string, i: number) => {
    const [owner, name] = repo.split('/');
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${OWNER_FIELDS} }`;
  };
  return `{ ${repos.map(one).join(' ')} }`;
}

/** the org proof, or why there isn't one */
export function orgProof(repo: string, found: RepoOwner | null | undefined, websites: readonly string[], psl: SuffixList): { org: string } | { why: string } {
  if (!found) return { why: 'the repo was not found on GitHub' };
  // github redirects a moved repo, so the old address still opens. the proof is about who has it now
  if (found.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return { why: `the repo has moved to ${found.nameWithOwner}` };
  const { __typename, isVerified, websiteUrl } = found.owner;
  if (__typename !== 'Organization') return { why: 'the owner is a personal account, which GitHub does not verify' };
  if (!isVerified) return { why: 'the owner is not a verified GitHub organization' };
  const host = hostOf(websiteUrl);
  // a shared ending (co.uk, github.io) sits above everyone's site and belongs to none of them
  if (!host || !psl.registrable(host)) return { why: 'the verified organization shows no website of its own' };
  return sameSite(host, websites) ? { org: host } : { why: `the organization is verified for ${host}, which is not one of the company's sites` };
}

/** profile websites are typed by hand: with or without https://, with a path, in capitals */
export function hostOf(link: string | null | undefined): string | undefined {
  if (!link) return undefined;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(link) ? link : `https://${link}`).hostname.toLowerCase();
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * one of the company's sites, below one (opensource.microsoft.com), or one step above one
 * (amazon.com for aws.amazon.com: whoever controls a domain controls what's under it).
 * a sibling is not the same site: on shared hosting the neighbours are strangers.
 */
export function sameSite(host: string, websites: readonly string[]): boolean {
  return websites.some((w) => host === w || host.endsWith(`.${w}`) || w.slice(w.indexOf('.') + 1) === host);
}

export interface Clash {
  company: string;
  site: string;
  /** the entry listed earlier that it could be taken for */
  like: { company: string; site: string };
}

/**
 * entries whose website could be taken for one listed earlier under another company: the same name
 * under another ending, a look-alike letter, one typo, or a decoy word around the name. the two
 * proofs can't catch this, since a look-alike domain can have a verified organization of its own.
 */
export function lookAlikes(entries: readonly Company[], psl: SuffixList): Clash[] {
  type Site = Clash['like'] & { name: string };
  const clashes: Clash[] = [];
  // what's listed so far, keyed by what a later site could share with it. first in keeps the key.
  // near: each name with a letter left out. two names one typo apart share one of those
  const bySite = new Map<string, Site>();
  const bySkeleton = new Map<string, Site>();
  const byName = new Map<string, Site>();
  const near = new Map<string, Site[]>();

  for (const e of entries) {
    const mine = e.websites.map((w) => {
      const site = psl.registrable(w) ?? w;
      return { company: e.company, site, name: site.slice(0, site.indexOf('.')) };
    });
    for (const m of mine) {
      const like =
        bySite.get(m.site) ??
        bySkeleton.get(skeleton(m.name)) ??
        siteNames(m.name).map((n) => byName.get(n)).find(Boolean) ??
        (m.name.length >= MIN_EDIT_LENGTH ? oneLetterOut(m.name).flatMap((k) => near.get(k) ?? []).find((o) => editDistance(m.name, o.name, 1) <= 1) : undefined);
      if (!like) continue;
      clashes.push({ company: e.company, site: m.site, like: { company: like.company, site: like.site } });
      break; // one is enough to hold the entry
    }
    // added after the search, so a company's own sites are never compared with each other
    for (const m of mine) {
      if (!bySite.has(m.site)) bySite.set(m.site, m);
      if (!bySkeleton.has(skeleton(m.name))) bySkeleton.set(skeleton(m.name), m);
      if (!byName.has(m.name)) byName.set(m.name, m);
      // short names are one letter apart by chance (box, fox)
      if (m.name.length >= MIN_EDIT_LENGTH) for (const k of oneLetterOut(m.name)) near.set(k, [...(near.get(k) ?? []), m]);
    }
  }
  return clashes;
}

/** the name, and the name with each letter left out in turn */
const oneLetterOut = (name: string): string[] => [name, ...new Set(Array.from(name, (_, i) => name.slice(0, i) + name.slice(i + 1)))];
