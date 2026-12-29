#!/usr/bin/env node
// when a skill changes after it was installed, the hook asks the user if the update lets the skill
// reach something new (src/integrations/skill-load.ts). this measures both sides of that rule on
// real skills. nothing from either dataset is kept in this repo, and no skill is ever run.
// the hook also asks when the repo a skill came from doesn't have the change (skill-source.ts).
// that isn't measured here: neither dataset says which repo a skill was installed from.
// needs `npm run build`.
//
//   node scripts/eval-updates.mjs history --index skills-index.json --cache .cache/skill-index [--per-repo 25]
//     the cost: real updates companies made to their own skills, read from the clones the index build
//     keeps (scripts/build-skill-index.mjs --cache). how often would a harmless update have asked?
//
//   node scripts/eval-updates.mjs poisoned --benign <dir> --malicious <dir>
//     the benefit: a dataset with one folder per skill, where a malicious skill is named after the
//     benign one it was made from (github.com/lxyeternal/MalSkillBench: name, or name__CI_B4).
//     the benign one is "installed", the malicious one arrives as its update.
//
//   either mode with --expect test/eval/expected.json holds the counts to the numbers in that file
//   and exits 1 when one is missed. ci runs both that way (.github/workflows/eval.yml and skill-index.yml).

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { decideSkill } from '../dist/core/skill-rules.js';
import { parseSubject } from '../dist/core/subject.js';
import { INSTALLS } from '../dist/integrations/skill-load.js';
import { changeSince, keep, reachesFurther, snapshot } from '../dist/skills/changes.js';
import { emptySkill, readSkillDir } from '../dist/skills/files.js';
import { inspect } from '../dist/skills/hidden.js';
import { expectFrom, holds } from './lib/expected.mjs';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    index: { type: 'string' },
    cache: { type: 'string', default: '.cache/skill-index' },
    'per-repo': { type: 'string', default: '25' },
    benign: { type: 'string' },
    malicious: { type: 'string' },
    expect: { type: 'string' },
  },
});

const subject = parseSubject('skill:./x');
const pct = (n, of) => `${n} of ${of} (${of ? Math.round((n / of) * 100) : 0}%)`;

/** what the load check would make of `after` arriving on top of `before` */
function update(before, after) {
  const blocked = (skill) => {
    const found = inspect(skill);
    const d = decideSkill(subject, { kind: 'skill', exists: true, errors: [], skills: [{ path: '', name: 'x', files: found.files, scripts: found.scripts, findings: found.findings, bundled: found.bundled, origin: { match: 'none' } }] });
    return d.contents === 'blocked';
  };
  // a skill that's blocked to begin with would never have been installed
  if (blocked(before)) return undefined;
  if (blocked(after)) return 'refused';
  return reachesFurther(changeSince(keep(snapshot(before, INSTALLS)), snapshot(after, INSTALLS))) ? 'asked' : 'note';
}

function report(title, counts, section) {
  const total = counts.refused + counts.asked + counts.note;
  console.log(`\n${title}: ${total}`);
  console.log(`  refused (a hidden or harmful part)     ${pct(counts.refused, total)}`);
  console.log(`  the user is asked                      ${pct(counts.asked, total)}`);
  console.log(`  loads, with a note for the agent       ${pct(counts.note, total)}`);
  if (args.expect) holds(expectFrom(args.expect, section), counts, total);
}

// ---- real updates, from git history

const TEXT = /\.(?:md|mdx|txt|py|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|ps1|psm1|json|ya?ml|toml|rb|pl|php|lua|bat|cmd|cfg|ini)$|(?:^|\/)[^./]+$/i;
const REF = 'refs/trueorigin/head';
// windows caps a command line at about 32k characters
const FETCH_AT_ONCE = 250;

function history() {
  if (!args.index) throw new Error('history needs --index <skills-index.json>');
  const text = readFileSync(args.index, 'utf8');
  // a signed index has its signature on the first line
  const index = JSON.parse(text.startsWith('{') ? text : text.slice(text.indexOf('\n') + 1));
  const counts = { refused: 0, asked: 0, note: 0 };
  for (const [at, source] of index.sources.entries()) {
    // the measure is what companies do to their own skills. community repos would change its meaning
    if (source.kind !== undefined && source.kind !== 'company') continue;
    const dir = join(args.cache, `${source.repo.replace('/', '__')}.git`);
    if (!existsSync(dir)) continue;
    // a blob that wasn't fetched stays missing: git would otherwise go and get them one at a time
    const git = (argv, input) => execFileSync('git', ['-C', dir, ...argv], { maxBuffer: 1 << 30, input, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
    const roots = index.skills.filter((s) => s.source === at && s.live).map((s) => (s.path === '' || s.path === '.' ? '' : `${s.path}/`)).sort((a, b) => b.length - a.length);

    // every commit that touched a skill folder, oldest first. the first one per folder is the publish, not an update
    const updates = [];
    const published = new Set();
    for (const entry of git(['log', '--first-parent', '--no-renames', '--format=@%H', '--name-only', REF]).toString().split('\n@').reverse()) {
      const [commit, ...files] = entry.replace(/^@/, '').split('\n');
      for (const root of new Set(files.filter(Boolean).map((f) => roots.find((r) => f.startsWith(r))))) {
        if (root === undefined) continue;
        if (published.has(root)) updates.push([commit, root]);
        else published.add(root);
      }
    }
    // an even spread over the repo's history, and the same picks on every run
    const step = Math.max(1, Math.floor(updates.length / Number(args['per-repo'])));
    const tree = (commit, root) => {
      const files = new Map();
      for (const line of git(['ls-tree', '-r', commit, '--', root || '.']).toString().split('\n')) {
        const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
        if (m && TEXT.test(m[2])) files.set(m[2].slice(root.length), m[1]);
      }
      return files;
    };
    const picks = updates.filter((_, i) => i % step === 0).slice(0, Number(args['per-repo'])).map(([commit, root]) => ({ before: tree(`${commit}^`, root), after: tree(commit, root) }));

    // the clones hold no file contents (the index doesn't need them), so the ones compared here are fetched by id
    const ids = [...new Set(picks.flatMap((p) => [...p.before.values(), ...p.after.values()]))];
    for (let i = 0; i < ids.length; i += FETCH_AT_ONCE) git(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', ...ids.slice(i, i + FETCH_AT_ONCE)]);
    const blobs = new Map();
    const out = ids.length ? git(['cat-file', '--batch'], `${ids.join('\n')}\n`) : Buffer.alloc(0);
    for (let i = 0; i < out.length; ) {
      const end = out.indexOf(10, i);
      const [id, type, size] = out.subarray(i, end).toString().split(' ');
      if (type === 'missing') i = end + 1;
      else {
        blobs.set(id, out.subarray(end + 1, end + 1 + Number(size)));
        i = end + 2 + Number(size);
      }
    }
    const skill = (files) => {
      const s = emptySkill();
      for (const [path, id] of files) if (blobs.has(id)) s.files.set(path, blobs.get(id));
      return s;
    };
    let read = 0;
    for (const p of picks) {
      const result = p.before.size && p.after.size ? update(skill(p.before), skill(p.after)) : undefined;
      if (!result) continue;
      counts[result]++;
      read++;
    }
    process.stderr.write(`  ${source.repo}: ${read} updates\n`);
  }
  report('real updates to official skills', counts, 'history');
}

// ---- poisoned updates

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

const longLines = (skill) => new Set((skill.files.get('SKILL.md') ?? Buffer.alloc(0)).toString().split('\n').map((l) => l.trim()).filter((l) => l.length > 20));

async function poisoned() {
  if (!args.benign || !args.malicious) throw new Error('poisoned needs --benign <dir> and --malicious <dir>');
  const benign = new Set(readdirSync(args.benign));
  const counts = { refused: 0, asked: 0, note: 0 };
  for (const name of readdirSync(args.malicious)) {
    const base = name.replace(/__[A-Z]+_B\d+$/, '');
    const [from, to] = benign.has(base) ? [skillRoot(join(args.benign, base)), skillRoot(join(args.malicious, name))] : [];
    if (!from || !to) continue;
    const [before, after] = [await readSkillDir(from), await readSkillDir(to)];
    // sharing a name isn't enough: only pairs where most of the original's instructions are still there count as an update
    const [had, has] = [longLines(before), longLines(after)];
    if ([...had].filter((l) => has.has(l)).length < had.size / 2) continue;
    const result = update(before, after);
    if (result) counts[result]++;
  }
  report('poisoned updates of a real skill', counts, 'poisoned');
}

const mode = positionals[0];
if (mode === 'history') history();
else if (mode === 'poisoned') await poisoned();
else {
  console.error('usage: eval-updates.mjs history --index <file> [--cache <dir>] | poisoned --benign <dir> --malicious <dir>');
  process.exit(1);
}
