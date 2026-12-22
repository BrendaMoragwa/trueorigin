// `trueorigin scan [path...]`: check every dependency a project lists, worst first

import type { TrueOrigin } from '../core/engine.js';
import { exitCodeFor } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import { InputError } from '../core/subject.js';
import type { VerdictLevel } from '../core/types.js';
import { ManifestError } from '../integrations/manifests.js';
import { scanProjects, type ScanReport } from '../integrations/project-scan.js';
import { c, formatVerdict, label, type FormatOptions } from './format.js';

// past this, listing every official name is just noise (--json has them all)
const LIST_OFFICIAL = 40;

const deps = (n: number) => `${n} ${n === 1 ? 'dependency' : 'dependencies'}`;

export interface ScanOptions extends FormatOptions {
  json: boolean;
  lockfiles: boolean;
}

export async function scan(engine: TrueOrigin, paths: readonly string[], opts: ScanOptions): Promise<number> {
  const live = !opts.json && process.stderr.isTTY;
  let report: ScanReport;
  try {
    report = await scanProjects(engine, paths, {
      lockfiles: opts.lockfiles,
      onStart(files, n) {
        if (live) process.stderr.write(c.dim(`Checking ${deps(n)} from ${files.join(', ')}...\n`));
      },
      // a lockfile scan can take a minute, so show it moving
      onProgress(done, total) {
        if (live && total > 20) process.stderr.write(`\r${c.dim(`  ${done}/${total}`)}${done === total ? '\r\x1b[K' : ''}`);
      },
    });
  } catch (e) {
    if (!(e instanceof ManifestError)) throw e;
    process.stderr.write(`${c.red('error')} ${e.message}\n`);
    return 1;
  }
  if (live && report.found) process.stderr.write('\n');

  const code = Math.max(0, ...report.all.map((r) => ('error' in r ? 1 : exitCodeFor(r.result.verdict))));
  if (opts.json) {
    const out = report.all.map((r) => ('error' in r ? { input: r.input, files: r.files, error: r.error.message } : { ...r.result, files: r.files }));
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return code;
  }
  if (!report.found) {
    process.stdout.write(`No dependencies listed in ${report.files.join(', ')}\n`);
    return 0;
  }
  process.stdout.write(`${render(report, opts)}\n`);
  return code;
}

function render({ problems, failed, official, all }: ScanReport, opts: FormatOptions): string {
  const out: string[] = [];
  for (const r of problems) out.push(formatVerdict(r.result, { ...opts, from: r.files.join(', ') }), '');
  for (const r of failed) {
    const why = r.error instanceof InputError ? r.error.message : `could not verify (${r.error.message})`;
    out.push(`${c.red('error')}  ${r.input} ${c.dim(`(${r.files.join(', ')})`)}: ${why}`, '');
  }
  if (official.length) {
    out.push(`${label('VERIFIED_OFFICIAL')}  ${deps(official.length)}`);
    const names = official.length <= LIST_OFFICIAL ? official.map((r) => displayPurl(r.result.subject)).join(', ') : '(--json lists them all)';
    out.push(c.dim(`  ${names}`), '');
  }

  const count = (...levels: VerdictLevel[]) => problems.filter((r) => levels.includes(r.result.verdict)).length;
  const summary = [
    `${official.length} official`,
    `${count('UNKNOWN')} can't confirm`,
    `${count('SUSPICIOUS', 'IMPERSONATION')} not official`,
    `${count('NOT_FOUND')} don't exist`,
    ...(failed.length ? [`${failed.length} could not be checked`] : []),
  ];
  out.push(c.bold(`${all.length} checked: ${summary.join(', ')}`));
  return out.join('\n');
}
