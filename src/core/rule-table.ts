// the shape of a verdict table, shared by package-rules.ts and repo-rules.ts

import type { Decision, Evidence, Strength, VerdictLevel } from './types.js';

/** one row. `then` gets the facts as the table sees them and the evidence gathered so far, which it may add to */
export interface Rule<V> {
  /** a name to read the table by, and to find the rule in a test */
  readonly id: string;
  readonly when: (v: V) => boolean;
  readonly then: (v: V, ev: Evidence[]) => Decision;
}

/** the first rule that holds decides. a table ends in a rule with no condition, so one always does */
export function firstMatch<V>(rules: readonly Rule<V>[], v: V, ev: Evidence[]): Decision {
  const rule = rules.find((r) => r.when(v));
  if (!rule) throw new Error('no rule matched');
  return rule.then(v, ev);
}

export const out = (verdict: VerdictLevel, strength: Strength, summary: string, evidence: Evidence[], canonical?: string): Decision =>
  canonical ? { verdict, strength, canonical, summary, evidence } : { verdict, strength, summary, evidence };

export const UNCONFIRMED = "Can't confirm this is the official source. Only use it if you trust the author.";

export const ago = (days: number): string => (days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);
