// what an update did to a skill, in terms a person can decide on: which files changed, and what the
// skill can get to now that it couldn't before. most real updates are wording (about 7 in 10, going
// by the history of the repos on our list) and add nothing here. a poisoned one nearly always does.

import { createHash } from 'node:crypto';
import type { SkillFiles } from './files.js';
import { blobId, unixText } from './fingerprint.js';
import { inspect, readable, safePath } from './hidden.js';
import { reachOf, type Does, type Installs, type Reach } from './reach.js';

export interface Fact {
  /** what it's stored and compared by */
  key: string;
  /** our sentence, with nothing from the skill in it */
  say: string;
  /** the name behind it (a host, a library, a file): only ever shown to the user */
  detail?: string;
  file: string;
  line?: number;
  /** only the skill's instructions mention it (see Reach.docsOnly): worth telling the agent, not worth a prompt */
  docsOnly?: true;
}

/** a skill folder as it is right now */
export interface Snapshot {
  files: Record<string, string>;
  facts: Fact[];
}

/** what's kept of a snapshot between loads. the facts are hashes: nothing a skill wrote is stored but its file names */
export interface Kept {
  files: Record<string, string>;
  facts: string[];
}

export interface Change {
  added: string[];
  changed: string[];
  removed: string[];
  /** what it can get to now, or gets a warning for now, that it didn't at the last load */
  gained: Fact[];
}

// past this many files the list of them isn't kept, and a change is reported without naming files
const MAX_FILES = 2000;

// each reads on its own after "New in this version:"
const SAY: Record<Exclude<Reach['kind'], 'does'>, string> = {
  host: "it names a web address it didn't before",
  install: "it installs or downloads something it didn't before",
  script: 'it has a new script',
  uses: "a script loads a library it didn't before",
};
const SAY_DOES: Record<Does, string> = {
  network: 'a script now talks to the network',
  programs: 'a script now runs other programs',
  logins: 'it now mentions where saved passwords or keys are kept',
  startup: 'it now sets something to run again later',
  admin: 'it now touches admin rights',
};

export function snapshot(skill: SkillFiles, installs: Installs): Snapshot {
  const { texts, scripts } = readable(skill);
  const facts: Fact[] = reachOf(texts, scripts, installs).map((r) => ({
    key: `${r.kind}:${r.value}`,
    say: r.kind === 'does' ? SAY_DOES[r.value as Does] : SAY[r.kind],
    ...(r.kind !== 'does' && r.kind !== 'script' && { detail: safePath(r.value.replace(/^(?:py|js):/, '')) }),
    file: r.file,
    ...(r.line && { line: r.line }),
    ...(r.docsOnly && (r.kind === 'host' || r.kind === 'install') && { docsOnly: true }),
  }));
  // a warning the last version didn't get is the same kind of news
  for (const f of inspect(skill).findings) {
    if (f.kind !== 'note') facts.push({ key: `warning:${f.rule}`, say: `it gets a new warning: ${f.what.charAt(0).toLowerCase()}${f.what.slice(1)}`, file: f.file, ...(f.line && { line: f.line }) });
  }
  const files: Record<string, string> = {};
  // line endings are left out, like in the skill's own fingerprint: git on windows rewrites them
  if (skill.files.size <= MAX_FILES) for (const [path, data] of skill.files) files[path] = blobId(unixText(data)).slice(0, 16);
  return { files, facts };
}

/**
 * the update lets the skill get to something on its own that it couldn't before. what only the
 * instructions mention doesn't count: the agent has to act on that with its tools, in plain sight
 */
export const reachesFurther = (c: Change): boolean => c.gained.some((f) => !f.docsOnly);

const hashed = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12);

export const keep = (s: Snapshot): Kept => ({ files: s.files, facts: s.facts.map((f) => hashed(f.key)) });

export function changeSince(was: Kept, now: Snapshot): Change {
  const before = new Set(was.facts);
  const paths = Object.keys(now.files);
  return {
    added: paths.filter((p) => !Object.hasOwn(was.files, p)),
    changed: paths.filter((p) => Object.hasOwn(was.files, p) && was.files[p] !== now.files[p]),
    removed: Object.keys(was.files).filter((p) => !Object.hasOwn(now.files, p)),
    gained: now.facts.filter((f) => !before.has(hashed(f.key))),
  };
}
