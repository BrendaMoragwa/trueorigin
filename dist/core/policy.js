const IDENTITY = { VERIFIED_OFFICIAL: 0, LIKELY_OFFICIAL: 1, UNKNOWN: 2, NOT_FOUND: 3, SUSPICIOUS: 4, IMPERSONATION: 5 };
const CONTENTS = { clear: 0, warnings: 1, unread: 2, blocked: 3 };
export const isOfficial = (v) => IDENTITY[v] <= IDENTITY.LIKELY_OFFICIAL;
const isFake = (v) => IDENTITY[v] >= IDENTITY.NOT_FOUND;
/** a skill nobody can review: part of it is hidden or harmful, or it couldn't be read */
export const unreviewable = (r) => r.contents === 'blocked' || r.contents === 'unread';
/** nothing should be installed on this result */
export const stops = (r) => isFake(r.verdict) || unreviewable(r);
export function actionFor(r, mode) {
    // --block is about fakes. a skill that can't be reviewed is stopped with or without it
    if (unreviewable(r))
        return 'block';
    if (isOfficial(r.verdict))
        return 'allow';
    return mode === 'block' && isFake(r.verdict) ? 'block' : 'warn';
}
/**
 * the skills in a result that got through without being confirmed: not official, and nothing
 * stopping them. these are the ones a seal is kept for (skills/seals.ts)
 */
export const unconfirmedSkills = (r) => (r.skills ?? []).filter((s) => !isOfficial(s.verdict) && !stops(s)).flatMap((s) => (s.digest ? [{ digest: s.digest, name: s.name }] : []));
// 0 official, 2 can't confirm, 3 stopped (1 is reserved for errors)
export const exitCodeFor = (r) => (stops(r) ? 3 : isOfficial(r.verdict) ? 0 : 2);
/**
 * "not official" is only ever said about who made something. a skill from someone we can't place
 * isn't a fake, so when one is stopped the answer says why instead: blocked, or not checked
 */
export function answerFor(r) {
    if (r.verdict === 'NOT_FOUND')
        return "DOESN'T EXIST";
    if (isFake(r.verdict))
        return 'NOT OFFICIAL';
    if (r.contents === 'blocked')
        return 'BLOCKED';
    if (r.contents === 'unread')
        return 'NOT CHECKED';
    return isOfficial(r.verdict) ? 'OFFICIAL' : "CAN'T CONFIRM";
}
export const worse = (a, b) => (CONTENTS[b] > CONTENTS[a] ? b : a);
/** higher is worse: who made it counts first, then what was found inside */
export const risk = (r) => IDENTITY[r.verdict] * 4 + CONTENTS[r.contents ?? 'clear'];
/** for sorting, worst first */
export const byRisk = (a, b) => risk(b) - risk(a);
