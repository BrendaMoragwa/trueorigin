// verdicts. each kind of subject has an ordered table of rules, and the first rule whose `when`
// holds decides (package-rules.ts, repo-rules.ts; site-rules.ts and skill-rules.ts are written out).
// the tables put negative rules above positive ones, otherwise a self-consistent typosquat would
// pass as official. the order in a table is the spec: a new rule goes where it belongs in the list.

import { decidePackage } from './package-rules.js';
import { decideRepo } from './repo-rules.js';
import { decideSite } from './site-rules.js';
import { decideSkill } from './skill-rules.js';
import type { Decision, Facts, Subject } from './types.js';

export function decide(subject: Subject, facts: Facts): Decision {
  if (facts.kind === 'site') return decideSite(facts);
  if (facts.kind === 'skill') return decideSkill(subject, facts);
  return facts.kind === 'package' ? decidePackage(subject, facts) : decideRepo(facts);
}
