// `trueorigin scan [path...]`: check every direct dependency a project lists, worst first

import { join } from 'node:path';
import type { TrueOrigin } from '../core/engine.js';
import { exitCodeFor } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import { InputError } from '../core/subject.js';
import type { Verdict, VerdictLevel } from '../core/types.js';
import { ManifestError, projectDependencies } from '../integrations/manifests.js';
import { c, formatVerdict, label, type FormatOptions } from './format.js';

const CONCURRENCY = 6;
const RANK: Record<VerdictLevel, number> = { IMPERSONATION: 0, SUSPICIOUS: 1, NOT_FOUND: 2, UNKNOWN: 3, LIKELY_OFFICIAL: 4, VERIFIED_OFFICIAL: 4 };
const official = (v: Verdict) => RANK[v.verdict] === 4;

export interface ScanOptions extends FormatOptions {
  json: boolean;
}

export async function scan(engine: TrueOrigin, paths: readonly string[], opts: ScanOptions): Promise<number> {
  const targets = paths.length ? paths : ['.'];
  const files: string[] = [];
  const from = new Map<string, string[]>();
  for (const target of targets) {
    let found;
    try {
      found = await projectDependencies(target);
    } catch (e) {
      if (!(e instanceof ManifestError)) throw e;
      process.stderr.write(`${c.red('error')} ${e.message}\n`);
      return 1;
    }
    // with several paths, say which one each file came from
    const show = (f: string) => (targets.length > 1 ? join(target, f) : f);
    files.push(...found.files.map(show));
    for (const d of found.deps) from.set(d.input, [...(from.get(d.input) ?? []), ...d.files.map(show)]);
  }

  const inputs = [...from.keys()];
  if (!inputs.length) {
    if (opts.json) process.stdout.write('[]\n');
    else process.stdout.write(`No dependencies listed in ${files.join(', ')}\n`);
    return 0;
  }
  if (!opts.json && process.stderr.isTTY) process.stderr.write(c.dim(`Checking ${inputs.length} dependencies from ${files.join(', ')}...\n\n`));

  const results = await engine.verifyMany(inputs, CONCURRENCY);
  const rows = inputs.map((input, i) => ({ input, files: from.get(input)!, result: results[i]! }));

  let code = 0;
  for (const { result } of rows) code = Math.max(code, result instanceof Error ? 1 : exitCodeFor(result.verdict));

  if (opts.json) {
    const out = rows.map(({ input, files, result }) => (result instanceof Error ? { input, files, error: result.message } : { ...result, files }));
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return code;
  }

  const verdicts = rows.flatMap((r) => (r.result instanceof Error ? [] : [{ ...r, result: r.result }]));
  const problems = verdicts.filter((r) => !official(r.result)).sort((a, b) => RANK[a.result.verdict] - RANK[b.result.verdict]);
  const fine = verdicts.filter((r) => official(r.result));
  const failed = rows.filter((r) => r.result instanceof Error);

  const out: string[] = [];
  for (const r of problems) out.push(formatVerdict(r.result, { ...opts, from: r.files.join(', ') }), '');
  for (const r of failed) {
    const e = r.result as Error;
    out.push(`${c.red('error')}  ${r.input} ${c.dim(`(${r.files.join(', ')})`)}: ${e instanceof InputError ? e.message : `could not verify (${e.message})`}`, '');
  }
  if (fine.length) out.push(`${label('VERIFIED_OFFICIAL')}  ${fine.length} ${fine.length === 1 ? 'dependency' : 'dependencies'}`, c.dim(`  ${fine.map((r) => displayPurl(r.result.subject)).join(', ')}`), '');

  const count = (...levels: VerdictLevel[]) => problems.filter((r) => levels.includes(r.result.verdict)).length;
  const summary = [
    `${fine.length} official`,
    `${count('UNKNOWN')} can't confirm`,
    `${count('SUSPICIOUS', 'IMPERSONATION')} not official`,
    `${count('NOT_FOUND')} don't exist`,
    ...(failed.length ? [`${failed.length} could not be checked`] : []),
  ];
  out.push(c.bold(`${rows.length} checked: ${summary.join(', ')}`));
  process.stdout.write(`${out.join('\n')}\n`);
  return code;
}
