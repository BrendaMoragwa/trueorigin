import type { Contents, Decision, VerdictLevel } from './types.js';

export type Mode = 'warn' | 'block';
export type Action = 'allow' | 'warn' | 'block';

/** what gets acted on: who made it, and for a skill what reading it found */
export type Outcome = Pick<Decision, 'verdict' | 'contents'>;

/** the one answer people see. the detailed levels stay in --details and --json */
export type Answer = 'OFFICIAL' | "CAN'T CONFIRM" | 'NOT OFFICIAL' | "DOESN'T EXIST" | 'BLOCKED' | 'NOT CHECKED';

const IDENTITY: Record<VerdictLevel, number> = { VERIFIED_OFFICIAL: 0, LIKELY_OFFICIAL: 1, UNKNOWN: 2, NOT_FOUND: 3, SUSPICIOUS: 4, IMPERSONATION: 5 };
const CONTENTS: Record<Contents, number> = { clear: 0, warnings: 1, unread: 2, blocked: 3 };

export const isOfficial = (v: VerdictLevel): boolean => IDENTITY[v] <= IDENTITY.LIKELY_OFFICIAL;
const isFake = (v: VerdictLevel): boolean => IDENTITY[v] >= IDENTITY.NOT_FOUND;

/** a skill nobody can review: part of it is hidden or harmful, or it couldn't be read */
export const unreviewable = (r: Outcome): boolean => r.contents === 'blocked' || r.contents === 'unread';

/** nothing should be installed on this result */
export const stops = (r: Outcome): boolean => isFake(r.verdict) || unreviewable(r);

export function actionFor(r: Outcome, mode: Mode): Action {
  // --block is about fakes. a skill that can't be reviewed is stopped with or without it
  if (unreviewable(r)) return 'block';
  if (isOfficial(r.verdict)) return 'allow';
  return mode === 'block' && isFake(r.verdict) ? 'block' : 'warn';
}

/**
 * the skills in a result that got through without being confirmed: not official, and nothing
 * stopping them. these are the ones a seal is kept for (skills/seals.ts)
 */
export const unconfirmedSkills = (r: Pick<Decision, 'skills'>): { digest: string; name: string }[] =>
  (r.skills ?? []).filter((s) => !isOfficial(s.verdict) && !stops(s)).flatMap((s) => (s.digest ? [{ digest: s.digest, name: s.name }] : []));

// 0 official, 2 can't confirm, 3 stopped (1 is reserved for errors)
export const exitCodeFor = (r: Outcome): number => (stops(r) ? 3 : isOfficial(r.verdict) ? 0 : 2);

/**
 * "not official" is only ever said about who made something. a skill from someone we can't place
 * isn't a fake, so when one is stopped the answer says why instead: blocked, or not checked
 */
export function answerFor(r: Outcome): Answer {
  if (r.verdict === 'NOT_FOUND') return "DOESN'T EXIST";
  if (isFake(r.verdict)) return 'NOT OFFICIAL';
  if (r.contents === 'blocked') return 'BLOCKED';
  if (r.contents === 'unread') return 'NOT CHECKED';
  return isOfficial(r.verdict) ? 'OFFICIAL' : "CAN'T CONFIRM";
}

export const worse = (a: Contents, b: Contents): Contents => (CONTENTS[b] > CONTENTS[a] ? b : a);

/** higher is worse: who made it counts first, then what was found inside */
export const risk = (r: Outcome): number => IDENTITY[r.verdict] * 4 + CONTENTS[r.contents ?? 'clear'];

/** for sorting, worst first */
export const byRisk = (a: Outcome, b: Outcome): number => risk(b) - risk(a);
