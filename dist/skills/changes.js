// what an update did to a skill, in terms a person can decide on: which files changed, and what the
// skill can get to now that it couldn't before. most real updates are wording (about 7 in 10, going
// by the history of the repos on our list) and add nothing here. a poisoned one nearly always does.
import { createHash } from 'node:crypto';
import { blobId, unixText } from './fingerprint.js';
import { inspect, readable, safePath } from './hidden.js';
import { reachOf } from './reach.js';
// past this many files the list of them isn't kept, and a change is reported without naming files
const MAX_FILES = 2000;
// each reads on its own after "New in this version:"
const SAY = {
    host: "it names a web address it didn't before",
    install: "it installs or downloads something it didn't before",
    script: 'it has a new script',
    uses: "a script loads a library it didn't before",
};
const SAY_DOES = {
    network: 'a script now talks to the network',
    programs: 'a script now runs other programs',
    logins: 'it now mentions where saved passwords or keys are kept',
    startup: 'it now sets something to run again later',
    admin: 'it now touches admin rights',
};
export function snapshot(skill, installs) {
    const { texts, scripts } = readable(skill);
    const facts = reachOf(texts, scripts, installs).map((r) => ({
        key: `${r.kind}:${r.value}`,
        say: r.kind === 'does' ? SAY_DOES[r.value] : SAY[r.kind],
        ...(r.kind !== 'does' && r.kind !== 'script' && { detail: safePath(r.value.replace(/^(?:py|js):/, '')) }),
        file: r.file,
        ...(r.line && { line: r.line }),
        ...(r.docsOnly && (r.kind === 'host' || r.kind === 'install') && { docsOnly: true }),
    }));
    // a warning the last version didn't get is the same kind of news
    for (const f of inspect(skill).findings) {
        if (f.kind !== 'note')
            facts.push({ key: `warning:${f.rule}`, say: `it gets a new warning: ${f.what.charAt(0).toLowerCase()}${f.what.slice(1)}`, file: f.file, ...(f.line && { line: f.line }) });
    }
    const files = {};
    // line endings are left out, like in the skill's own fingerprint: git on windows rewrites them
    if (skill.files.size <= MAX_FILES)
        for (const [path, data] of skill.files)
            files[path] = blobId(unixText(data)).slice(0, 16);
    return { files, facts };
}
/**
 * the update lets the skill get to something on its own that it couldn't before. what only the
 * instructions mention doesn't count: the agent has to act on that with its tools, in plain sight
 */
export const reachesFurther = (c) => c.gained.some((f) => !f.docsOnly);
const hashed = (key) => createHash('sha256').update(key).digest('hex').slice(0, 12);
export const keep = (s) => ({ files: s.files, facts: s.facts.map((f) => hashed(f.key)) });
export function changeSince(was, now) {
    const before = new Set(was.facts);
    const paths = Object.keys(now.files);
    return {
        added: paths.filter((p) => !Object.hasOwn(was.files, p)),
        changed: paths.filter((p) => Object.hasOwn(was.files, p) && was.files[p] !== now.files[p]),
        removed: Object.keys(was.files).filter((p) => !Object.hasOwn(now.files, p)),
        gained: now.facts.filter((f) => !before.has(hashed(f.key))),
    };
}
