// the numbers in test/eval/expected.json, as floors and ceilings on what an eval script counts.
// shared by eval-updates.mjs and known-bad.mjs, so ci fails the same way for both.

import { readFileSync } from 'node:fs';

/** one section of the file, by name */
export function expectFrom(file, section) {
  const all = JSON.parse(readFileSync(file, 'utf8'));
  if (!all[section]) throw new Error(`${file} has no "${section}" section`);
  return all[section];
}

/**
 * checks `counts` against a section. a rule can name a count, or "total" for the sum handed in.
 * min/max are plain numbers, minPercent/maxPercent are shares of the total. sets the exit code on a miss.
 */
export function holds(rules, counts, total) {
  const misses = [];
  for (const [key, rule] of Object.entries(rules)) {
    const n = key === 'total' ? total : counts[key];
    if (n === undefined) continue;
    const pct = total ? (n / total) * 100 : 0;
    if (rule.min !== undefined && n < rule.min) misses.push(`${key}: ${n}, expected at least ${rule.min}`);
    if (rule.max !== undefined && n > rule.max) misses.push(`${key}: ${n}, expected at most ${rule.max}`);
    if (rule.minPercent !== undefined && pct < rule.minPercent) misses.push(`${key}: ${pct.toFixed(1)}%, expected at least ${rule.minPercent}%`);
    if (rule.maxPercent !== undefined && pct > rule.maxPercent) misses.push(`${key}: ${pct.toFixed(1)}%, expected at most ${rule.maxPercent}%`);
  }
  if (misses.length) {
    console.error(`\nexpected numbers missed:\n  ${misses.join('\n  ')}`);
    process.exitCode = 1;
  } else {
    console.log('\nexpected numbers hold');
  }
  return misses.length === 0;
}
