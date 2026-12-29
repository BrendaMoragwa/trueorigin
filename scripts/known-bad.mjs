#!/usr/bin/env node
// keeps data/skills/known-bad.json: fingerprints of skills reported as malicious, and nothing else
// from them. a sample's entry is its folder digest and the hash of each of its own files, meaning
// the files it shares with no fine skill. the fine skills are the benign half of the same dataset,
// since a poisoned sample keeps most of the files of the skill it was built from, and those files
// must never match. needs `npm run build`.
//
//   node scripts/known-bad.mjs add --malicious <dir> --benign <dir> --source "MalSkillBench wild set"
//        --url https://github.com/lxyeternal/MalSkillBench [--commit <sha>] [--names <inventory> --kinds WILD,TEST]
//        [--list data/skills/known-bad.json]
//     one folder per skill under each dir. replaces the set with that source name, or adds it.
//     --names is the dataset's inventory file (lines like "WILD  name  <-  path"); with --kinds only
//     samples of those kinds are taken.
//
//   node scripts/known-bad.mjs check --malicious <dir> --benign <dir> [--names ... --kinds ...] [--list ...]
//        [--expect test/eval/expected.json]
//     every sample should match the list, and no fine skill should. this is what ci runs.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readSkillDir } from '../dist/skills/files.js';
import { blobId, localDigests, seal, unixText } from '../dist/skills/fingerprint.js';
import { badName, badProblems } from '../dist/skills/known-bad.js';
import { expectFrom, holds } from './lib/expected.mjs';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    malicious: { type: 'string' },
    benign: { type: 'string' },
    source: { type: 'string' },
    url: { type: 'string' },
    commit: { type: 'string' },
    names: { type: 'string' },
    kinds: { type: 'string' },
    list: { type: 'string', default: 'data/skills/known-bad.json' },
    expect: { type: 'string' },
  },
});

// a file this small (an empty __init__.py, a one-line config) is in too many skills to mean anything
const MIN_FILE_BYTES = 200;
const LITTER = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
const SHOWN = 10;

/** same hash the index keeps for a file: git's blob id with windows line endings undone, cut to 16 hex */
const hash16 = (data) => blobId(unixText(data)).slice(0, 16);

/** the shallowest folder with a SKILL.md, so a dataset can nest them */
function skillRoot(dir, depth = 0) {
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name.toLowerCase() === 'skill.md')) return dir;
  if (depth >= 3) return undefined;
  for (const e of entries) {
    const found = e.isDirectory() ? skillRoot(join(dir, e.name), depth + 1) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** sample name -> kind, from an inventory file. the label lines repeat the names and are skipped */
function kindsOf(file) {
  const out = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z]+)\s+(.+?)\s+<-\s/.exec(line);
    if (m && !m[1].endsWith('_LABEL')) out.set(m[2], m[1]);
  }
  return out;
}

/** every skill folder directly under `dir`, in name order. `only` narrows to the kinds wanted */
async function* samples(dir, only) {
  for (const name of readdirSync(dir).sort()) {
    if (only && !only.has(name)) continue;
    const root = skillRoot(join(dir, name));
    if (root) yield { name, skill: await readSkillDir(root, false) };
  }
}

/** the names of the kinds asked for, or undefined for all */
function wanted() {
  if (!args.kinds) return undefined;
  if (!args.names) throw new Error('--kinds needs --names <inventory file>');
  const kinds = new Set(args.kinds.split(','));
  return new Set([...kindsOf(args.names)].filter(([, kind]) => kinds.has(kind)).map(([name]) => name));
}

/** everything a fine skill has: its digests, and the hash of every file in it */
async function fine(dir) {
  const files = new Set();
  const digests = new Set();
  let n = 0;
  for await (const { skill } of samples(dir)) {
    n++;
    for (const d of skill.files.values()) files.add(hash16(d));
    for (const d of localDigests(skill.files, skill.links)) digests.add(d);
  }
  console.error(`${n} fine skills read`);
  return { files, digests };
}

function need(...keys) {
  for (const k of keys) if (!args[k]) throw new Error(`${positionals[0]} needs --${k}`);
}

async function add() {
  need('malicious', 'benign', 'source', 'url');
  const list = JSON.parse(readFileSync(args.list, 'utf8'));
  const ok = await fine(args.benign);
  const set = { source: args.source, url: args.url, ...(args.commit && { commit: args.commit }), added: new Date().toISOString().slice(0, 10), skills: {} };
  let n = 0;
  let same = 0;
  for await (const { name, skill } of samples(args.malicious, wanted())) {
    const digest = seal(skill.files, skill.links);
    // the same files as a fine skill: a label is wrong somewhere, and fine skills are never blocked
    if (ok.digests.has(digest)) {
      same++;
      continue;
    }
    const own = [...skill.files].filter(([p, d]) => !LITTER.test(p) && d.byteLength >= MIN_FILE_BYTES).map(([, d]) => hash16(d));
    set.skills[digest] = { name: badName(name) || 'sample', files: [...new Set(own.filter((h) => !ok.files.has(h)))].sort() };
    n++;
  }
  list.sets = [...list.sets.filter((s) => s.source !== set.source), set];
  const problems = badProblems(list);
  if (problems.length) throw new Error(`the list would have problems:\n  ${problems.join('\n  ')}`);
  writeFileSync(args.list, `${JSON.stringify(list, null, 2)}\n`);
  console.error(`${set.source}: ${n} samples fingerprinted${same ? `, ${same} identical to a fine skill left out` : ''} -> ${args.list}`);
}

async function check() {
  need('malicious', 'benign');
  const list = JSON.parse(readFileSync(args.list, 'utf8'));
  const problems = badProblems(list);
  if (problems.length) throw new Error(`${args.list} has problems:\n  ${problems.join('\n  ')}`);
  const digests = new Set(list.sets.flatMap((s) => Object.keys(s.skills)));
  const files = new Set(list.sets.flatMap((s) => Object.values(s.skills).flatMap((e) => e.files)));
  const matches = (skill) => (localDigests(skill.files, skill.links).some((d) => digests.has(d)) ? 'folder' : [...skill.files.values()].some((d) => files.has(hash16(d))) ? 'file' : undefined);

  const counts = { matched: 0, missed: 0, benign: 0 };
  const by = { folder: 0, file: 0 };
  const missed = [];
  for await (const { name, skill } of samples(args.malicious, wanted())) {
    const how = matches(skill);
    if (how) {
      counts.matched++;
      by[how]++;
    } else {
      counts.missed++;
      missed.push(name);
    }
  }
  const hits = [];
  for await (const { name, skill } of samples(args.benign)) {
    if (matches(skill)) {
      counts.benign++;
      hits.push(name);
    }
  }
  const total = counts.matched + counts.missed;
  console.log(`reported skills matched: ${counts.matched} of ${total} (${by.folder} by folder, ${by.file} by a file)`);
  if (missed.length) console.log(`  not matched: ${missed.slice(0, SHOWN).join(', ')}${missed.length > SHOWN ? ` and ${missed.length - SHOWN} more` : ''}`);
  console.log(`fine skills matched: ${counts.benign}`);
  if (hits.length) console.log(`  ${hits.slice(0, SHOWN).join(', ')}${hits.length > SHOWN ? ` and ${hits.length - SHOWN} more` : ''}`);
  if (args.expect) holds(expectFrom(args.expect, 'known-bad'), counts, total);
}

const mode = positionals[0];
if (mode === 'add') await add();
else if (mode === 'check') await check();
else {
  console.error('usage: known-bad.mjs add --malicious <dir> --benign <dir> --source <name> --url <repo url> | check --malicious <dir> --benign <dir>');
  process.exit(1);
}
