import type { VerdictLevel } from './types.js';

export type Mode = 'warn' | 'block';
export type Action = 'allow' | 'warn' | 'block';

export function actionFor(verdict: VerdictLevel, mode: Mode): Action {
  switch (verdict) {
    case 'VERIFIED_OFFICIAL':
    case 'LIKELY_OFFICIAL':
      return 'allow';
    case 'UNKNOWN':
      return 'warn';
    default:
      return mode === 'block' ? 'block' : 'warn';
  }
}

const SEVERITY: Record<VerdictLevel, number> = {
  VERIFIED_OFFICIAL: 0,
  LIKELY_OFFICIAL: 0,
  UNKNOWN: 2,
  SUSPICIOUS: 3,
  IMPERSONATION: 3,
  NOT_FOUND: 3,
};

// 0 official, 2 unknown, 3 risky (1 is reserved for errors)
export const exitCodeFor = (v: VerdictLevel): number => SEVERITY[v];

// for lists of results: worst first
const RANK: Record<VerdictLevel, number> = { IMPERSONATION: 0, SUSPICIOUS: 1, NOT_FOUND: 2, UNKNOWN: 3, LIKELY_OFFICIAL: 4, VERIFIED_OFFICIAL: 4 };
export const byRisk = (a: VerdictLevel, b: VerdictLevel): number => RANK[a] - RANK[b];
export const isOfficial = (v: VerdictLevel): boolean => RANK[v] === 4;
