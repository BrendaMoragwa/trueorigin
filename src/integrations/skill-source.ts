// where a changed skill's files came from. what an update adds (skills/changes.ts) says nothing about
// one that only rewrites the instructions, and that's the cheapest thing to poison. so a changed
// skill is traced too: the repo it was installed from, and the repo the list ties it to, are asked
// whether they have exactly these files now. it's the check a skill gets at install, run on the
// repo, and the fingerprints are compared. nothing in the skill's own text is taken into account.
//
// it can't tell a publisher who poisons their own repo from one who doesn't: both "have these files".
// what it settles is whether the change came from the publisher at all.

import { isOfficial, stops } from '../core/policy.js';
import { parseRepoUrl, repoSlug } from '../core/repo.js';
import { parseSubject } from '../core/subject.js';
import type { SkillRow, Verdict } from '../core/types.js';

/** the ordinary check, on a repo. undefined: no answer in the time there was */
export type Check = (input: string) => Promise<Verdict | Error | undefined>;

export type Trace =
  /** a publisher on the list has these files in its repo: this is their newest version */
  | { files: 'official'; repo: string }
  /** the repo has them, and nobody can confirm who is behind the repo */
  | { files: 'there'; repo: string }
  /** the repo answered, and these aren't the files it has */
  | { files: 'missing'; repo: string }
  /** nobody could be asked */
  | { files: 'unknown'; repo: string; why: string };

// each repo is a download. the one it was installed from at its branch and at HEAD, and one the list names
const MAX_ASKED = 3;

/** owner/repo[@ref] out of what a seal says was checked (skill:owner/repo@ref#name). a folder or another host is no repo to ask */
export function repoOf(from: string | undefined): string | undefined {
  if (!from) return undefined;
  try {
    const s = parseSubject(from);
    return s.ecosystem === 'skill' && !s.local && !s.elsewhere ? `${s.name}${s.version ? `@${s.version}` : ''}` : undefined;
  } catch {
    return undefined;
  }
}

/** the repos the check itself points at as the real home of these skills, as owner/repo */
export function homesOf(rows: readonly SkillRow[]): string[] {
  return rows.flatMap((s) => {
    const repo = s.canonical ? parseRepoUrl(s.canonical) : undefined;
    return repo ? [repoSlug(repo)] : [];
  });
}

/**
 * asks each repo in turn until one has every one of `digests`. `sources` are owner/repo[@ref], the
 * likeliest first. undefined when there's no repo to ask, or nothing to ask it about
 */
export async function trace(digests: readonly string[], sources: readonly string[], check: Check): Promise<Trace | undefined> {
  if (!digests.length) return undefined;
  let missing: Trace | undefined;
  let unknown: Trace | undefined;
  for (const source of withHead(sources).slice(0, MAX_ASKED)) {
    const repo = bare(source);
    const got = has(await check(`skill:${source}`), digests);
    if (got === 'official' || got === 'there') return { files: got, repo };
    if (got === 'missing') missing ??= { files: 'missing', repo };
    else unknown ??= { files: 'unknown', repo, why: got.why };
  }
  // one repo saying no is an answer, whatever kept the others from giving theirs
  return missing ?? unknown;
}

const bare = (source: string): string => source.replace(/@.*$/, '');
const PINNED = /@[0-9a-f]{40}$/i;

/**
 * a skill installed from a branch may have been updated from the default one since: both are asked.
 * a commit never changes, so it only ever has the files that were installed, and those aren't these
 */
function withHead(sources: readonly string[]): string[] {
  return [...new Set(sources.flatMap((s) => (PINNED.test(s) ? [bare(s)] : [s, bare(s)])))];
}

function has(v: Verdict | Error | undefined, digests: readonly string[]): 'official' | 'there' | 'missing' | { why: string } {
  if (v === undefined) return { why: 'ran out of time' };
  if (v instanceof Error) return { why: v.message };
  const rows = v.skills ?? [];
  const byDigest = new Map(rows.flatMap((s): [string, SkillRow][] => (s.digest ? [[s.digest, s]] : [])));
  const found = digests.flatMap((d) => byDigest.get(d) ?? []);
  if (found.length === digests.length) return found.every((s) => isOfficial(s.verdict) && !stops(s)) ? 'official' : 'there';
  // gone, private, or holding no skills at all is not the repo saying "not mine"
  if (v.verdict === 'NOT_FOUND') return { why: 'it is gone, private or has no skills now' };
  // a skill it couldn't hold in full has no fingerprint, so it may be the one
  if (v.contents === 'unread' || rows.some((s) => !s.digest)) return { why: 'it is too big to read in full' };
  return 'missing';
}
