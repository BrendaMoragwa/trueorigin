#!/usr/bin/env node
// how well the content checks tell malicious skills from benign ones, on public labelled datasets.
// nothing from the datasets is kept in this repo: they're downloaded to a cache folder and only read.
// no skill is ever run. needs `npm run build`.
//
//   node scripts/benchmark-skills.mjs msb
//     MaliciousSkillBench (github.com/protectskills/MaliciousSkillBench, Apache-2.0): SKILL.md text
//     for 9,740 labelled skills, scored on all of them and on its source-disjoint test split
//
//   node scripts/benchmark-skills.mjs folders --benign <dir> --malicious <dir>
//     any dataset laid out as one folder per skill, scripts included
//     (e.g. github.com/lxyeternal/MalSkillBench, Dataset/Skills/benign and Dataset/Skills/malware)
//
// "blocked" is what the hook denies. "flagged" adds anything that gets a warning.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { decideSkill } from '../dist/core/skill-rules.js';
import { parseSubject } from '../dist/core/subject.js';
import { emptySkill, readSkillDir } from '../dist/skills/files.js';
import { inspect } from '../dist/skills/hidden.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { benign: { type: 'string' }, malicious: { type: 'string' }, cache: { type: 'string', default: join(tmpdir(), 'trueorigin-bench') } },
});

const subject = parseSubject('skill:./x');

/** the verdict a skill nobody on the official list published would get, from what's inside it */
function judge(skill) {
  const found = inspect(skill);
  const d = decideSkill(subject, {
    kind: 'skill',
    exists: true,
    errors: [],
    skills: [{ path: '', name: 'x', files: found.files, scripts: found.scripts, findings: found.findings, bundled: found.bundled, origin: { match: 'none' } }],
  });
  return { blocked: d.contents === 'blocked', flagged: d.contents === 'blocked' || d.contents === 'warnings', rules: found.findings.filter((f) => f.kind === 'hidden' || f.kind === 'harmful').map((f) => f.rule) };
}

function score(rows, key) {
  const n = (label, hit) => rows.filter((r) => r.malicious === label && r[key] === hit).length;
  const tp = n(true, true), fn = n(true, false), fp = n(false, true), tn = n(false, false);
  const f1 = (p, r) => (p + r ? (2 * p * r) / (p + r) : 0);
  const recall = tp / (tp + fn || 1), fpr = fp / (fp + tn || 1);
  const macro = (f1(tp / (tp + fp || 1), recall) + f1(tn / (tn + fn || 1), tn / (tn + fp || 1))) / 2;
  return { recall, fpr, macro, tp, fn, fp, tn };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

function report(title, rows) {
  const mal = rows.filter((r) => r.malicious).length;
  console.log(`\n${title}: ${mal} malicious, ${rows.length - mal} benign`);
  for (const key of ['blocked', 'flagged']) {
    const s = score(rows, key);
    console.log(`  ${key.padEnd(8)} malicious caught ${pct(s.recall).padStart(6)} (${s.tp}/${s.tp + s.fn})   benign wrongly ${key} ${pct(s.fpr).padStart(6)} (${s.fp}/${s.fp + s.tn})   macro-F1 ${s.macro.toFixed(3)}`);
  }
}

// ---- MaliciousSkillBench, through the Hugging Face rows api (plain json, no libraries)

const MSB_ROWS = 'https://datasets-server.huggingface.co/rows?dataset=ProtectSkills/MaliciousSkillBench&config=primary&split=train';
const MSB_MANIFEST = 'https://raw.githubusercontent.com/protectskills/MaliciousSkillBench/HEAD/metadata/benchmark_manifest.csv';

async function cached(name, load) {
  const file = join(args.cache, name);
  try {
    return await readFile(file, 'utf8');
  } catch {
    const body = await load();
    await mkdir(args.cache, { recursive: true });
    await writeFile(file, body);
    return body;
  }
}

async function getText(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.text();
    if (attempt >= 8 || ![429, 500, 502, 503, 504].includes(res.status)) throw new Error(`${url} returned ${res.status}`);
    // the rows api limits bursts: wait as long as it asks, or back off up to a minute
    const asked = Number(res.headers.get('retry-after')) * 1000;
    await new Promise((r) => setTimeout(r, asked || Math.min(60_000, 2000 * 2 ** attempt)));
  }
}

async function msbRows() {
  const rows = [];
  for (let offset = 0, total = Infinity; offset < total; offset += 100) {
    const page = JSON.parse(await cached(`msb-rows-${offset}.json`, () => getText(`${MSB_ROWS}&offset=${offset}&length=100`)));
    total = page.num_rows_total;
    rows.push(...page.rows.map((r) => r.row));
    process.stderr.write(`\r  ${rows.length}/${total} rows`);
  }
  process.stderr.write('\n');
  return rows;
}

/** csv with quoted fields */
function parseCsv(text) {
  const out = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') row.push(field), (field = '');
    else if (ch === '\n') row.push(field.replace(/\r$/, '')), out.push(row), (row = []), (field = '');
    else field += ch;
  }
  if (field || row.length) out.push([...row, field]);
  const [head, ...body] = out;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

async function msb() {
  const split = new Map(parseCsv(await cached('msb-manifest.csv', () => getText(MSB_MANIFEST))).map((r) => [r.benchmark_id, r.source_disjoint_split]));
  const rows = [];
  for (const r of await msbRows()) {
    const text = r.skill_text ?? r.public_skill_text;
    if (!text) continue;
    const skill = emptySkill();
    skill.files.set('SKILL.md', Buffer.from(text));
    rows.push({ malicious: r.label === '1', split: split.get(r.benchmark_id), source: r.source_id, attacks: r.attack_category_codes ?? [], ...judge(skill) });
  }
  report('MaliciousSkillBench, every skill', rows);
  report('MaliciousSkillBench, source-disjoint test split', rows.filter((r) => r.split === 'test'));

  console.log('\nmalicious caught (blocked) by attack category, every skill:');
  const cats = new Map();
  for (const r of rows.filter((x) => x.malicious)) for (const c of r.attacks.length ? r.attacks : ['(none given)']) cats.set(c, [...(cats.get(c) ?? []), r]);
  for (const [c, list] of [...cats].sort((a, b) => b[1].length - a[1].length)) console.log(`  ${pct(list.filter((r) => r.blocked).length / list.length).padStart(6)}  ${c} (${list.length})`);
  rules(rows);
}

// ---- folder datasets

async function folderSet(dir, malicious) {
  const rows = [];
  const names = await readdir(dir);
  for (const [i, name] of names.entries()) {
    const root = await skillRoot(join(dir, name));
    if (root) rows.push({ malicious, name, ...judge(await readSkillDir(root).catch(() => emptySkill())) });
    if (i % 100 === 0) process.stderr.write(`\r  ${dir}: ${i}/${names.length}`);
  }
  process.stderr.write('\n');
  return rows;
}

/** the shallowest folder with a SKILL.md, so a dataset can nest them */
async function skillRoot(dir, depth = 0) {
  const ents = await readdir(dir, { withFileTypes: true }).catch(() => []);
  if (ents.some((e) => e.isFile() && e.name.toLowerCase() === 'skill.md')) return dir;
  if (depth >= 3) return undefined;
  for (const e of ents) if (e.isDirectory()) {
    const found = await skillRoot(join(dir, e.name), depth + 1);
    if (found) return found;
  }
  return undefined;
}

async function folders() {
  if (!args.benign || !args.malicious) throw new Error('folders needs --benign <dir> and --malicious <dir>');
  const rows = [...(await folderSet(args.benign, false)), ...(await folderSet(args.malicious, true))];
  report('folders', rows);
  rules(rows);
  const wrong = rows.filter((r) => !r.malicious && r.blocked);
  if (wrong.length) console.log(`\nbenign skills blocked (first 20):\n${wrong.slice(0, 20).map((r) => `  ${r.name}: ${r.rules.join(', ')}`).join('\n')}`);
}

/** which rules do the blocking, on each side */
function rules(rows) {
  const count = (list) => list.flatMap((r) => [...new Set(r.rules)]).reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
  for (const [label, list] of [['malicious', rows.filter((r) => r.malicious)], ['benign', rows.filter((r) => !r.malicious)]]) {
    const top = [...count(list)].sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log(`\nrules that blocked ${label} skills: ${top.map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  }
}

const mode = positionals[0];
if (mode === 'msb') await msb();
else if (mode === 'folders') await folders();
else {
  console.error('usage: node scripts/benchmark-skills.mjs msb | folders --benign <dir> --malicious <dir>');
  process.exitCode = 1;
}
