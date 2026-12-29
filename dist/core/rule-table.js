// the shape of a verdict table, shared by package-rules.ts and repo-rules.ts
/** the first rule that holds decides. a table ends in a rule with no condition, so one always does */
export function firstMatch(rules, v, ev) {
    const rule = rules.find((r) => r.when(v));
    if (!rule)
        throw new Error('no rule matched');
    return rule.then(v, ev);
}
export const out = (verdict, strength, summary, evidence, canonical) => canonical ? { verdict, strength, canonical, summary, evidence } : { verdict, strength, summary, evidence };
export const UNCONFIRMED = "Can't confirm this is the official source. Only use it if you trust the author.";
export const ago = (days) => (days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);
