// skills reported as malicious, by fingerprint. data/skills/known-bad.json keeps hashes only: a
// folder digest per sample, and the hash of each file that is the sample's own. a skill that
// matches one is blocked whoever published it, and the answer names the list it came from.
// the samples themselves are never copied into this repo. scripts/known-bad.mjs maintains the file.
import { plainName } from './names.js';
/** the finding's rule name. the one finding that stops a skill whoever published it */
export const KNOWN_BAD_RULE = 'known-bad';
// the name and the source are shown to the user and the agent, so they get the plain-characters rule
export const BAD_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SOURCE = /^[A-Za-z0-9][A-Za-z0-9 .,()'-]{0,79}$/;
const DIGEST = /^[0-9a-f]{32}$/;
const FILE_HASH = /^[0-9a-f]{16}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const GITHUB = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/?$/;
/** every problem in the list, so one run fixes them all. empty = good */
export function badProblems(json) {
    const sets = json?.sets;
    if (!Array.isArray(sets))
        return ['"sets" must be a list'];
    const problems = [];
    sets.forEach((s, i) => {
        const label = typeof s?.source === 'string' ? s.source : `set ${i}`;
        const bad = (why) => problems.push(`${label}: ${why}`);
        if (!SOURCE.test(String(s?.source)))
            bad('"source" must be a short plain name');
        if (!GITHUB.test(String(s?.url)))
            bad('"url" must be a GitHub repo address');
        if (s.commit !== undefined && !/^[0-9a-f]{40}$/.test(String(s.commit)))
            bad('"commit" must be a full sha');
        if (!DAY.test(String(s?.added)))
            bad('"added" must be yyyy-mm-dd');
        if (!s.skills || typeof s.skills !== 'object' || Array.isArray(s.skills)) {
            bad('"skills" must be an object keyed by digest');
            return;
        }
        for (const [digest, entry] of Object.entries(s.skills)) {
            if (!DIGEST.test(digest))
                bad(`${digest}: not a folder digest`);
            if (!BAD_NAME.test(String(entry?.name)))
                bad(`${digest}: "name" must be lowercase letters, digits and dashes`);
            if (!Array.isArray(entry?.files) || !entry.files.every((f) => FILE_HASH.test(f)))
                bad(`${digest}: "files" must be a list of 16-hex file hashes`);
        }
    });
    return problems;
}
/** the index's lookups, with the file hashes `shared` with official skills left out: those prove nothing */
export function indexBad(list, shared) {
    return list.sets.map((s) => {
        const digests = {};
        const files = {};
        for (const [digest, { name, files: own }] of Object.entries(s.skills)) {
            digests[digest] = name;
            for (const f of own)
                if (!shared.has(f))
                    files[f] = name;
        }
        return { source: s.source, url: s.url, digests, files };
    });
}
/** shape check for an index section, which is signed but still parsed before it's trusted */
export function goodBad(b) {
    const x = b;
    const names = (o) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every((n) => typeof n === 'string' && BAD_NAME.test(n));
    return !!x && typeof x === 'object' && SOURCE.test(String(x.source)) && GITHUB.test(String(x.url)) && names(x.digests) && names(x.files);
}
export const badName = (s) => plainName(s).slice(0, 64);
