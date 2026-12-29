// `trueorigin scan [path...]`: check every dependency a project lists, worst first.
// `trueorigin scan --skills`: the same for the skills installed on this machine

import type { TrueOrigin } from '../core/engine.js';
import { answerFor, exitCodeFor, type Answer } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import { InputError } from '../core/subject.js';
import { ManifestError } from '../integrations/manifests.js';
import { checkListed, scanProjects, type ScanReport } from '../integrations/project-scan.js';
import { findInstalledSkills } from '../skills/installed.js';
import { c, formatVerdict, label, type FormatOptions } from './format.js';

// past this, listing every official name is just noise (--json has them all)
const LIST_OFFICIAL = 40;

type Noun = (n: number) => string;
const deps: Noun = (n) => `${n} ${n === 1 ? 'dependency' : 'dependencies'}`;
const skills: Noun = (n) => `${n} ${n === 1 ? 'skill' : 'skills'}`;

export interface ScanOptions extends FormatOptions {
  json: boolean;
  lockfiles: boolean;
  /** installed skills instead of dependencies. a path is the project whose skill folders count too */
  skills?: boolean;
}

export async function scan(engine: TrueOrigin, paths: readonly string[], opts: ScanOptions): Promise<number> {
  const live = !opts.json && process.stderr.isTTY;
  if (opts.skills) return scanSkills(engine, paths, opts, live);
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

  if (opts.json) return printJson(report);
  if (!report.found) {
    process.stdout.write(`No dependencies listed in ${report.files.join(', ')}\n`);
    return 0;
  }
  process.stdout.write(`${render(report, opts)}\n`);
  return exitCode(report);
}

async function scanSkills(engine: TrueOrigin, paths: readonly string[], opts: ScanOptions, live: boolean): Promise<number> {
  if (paths.length > 1) throw new InputError('scan --skills takes one project folder');
  const found = await findInstalledSkills({ cwd: paths[0] ?? process.cwd() });
  if (live && found.length) process.stderr.write(c.dim(`Checking ${skills(found.length)}...\n`));
  // named by where it's installed. `files` are the other places the same folder is linked into
  const report = await checkListed(engine, [], found.map((s) => [`skill:${s.seenAt[0]}`, s.seenAt.slice(1)]));
  if (opts.json) return printJson(report);
  process.stdout.write(found.length ? `${render(report, opts, skills, (files) => files.length ? `${files.join(', ')} too` : '')}\n` : 'No installed skills found\n');
  return exitCode(report);
}

const exitCode = (report: ScanReport) => Math.max(0, ...report.all.map((r) => ('error' in r ? 1 : exitCodeFor(r.result))));

function printJson(report: ScanReport): number {
  const out = report.all.map((r) => ('error' in r ? { input: r.input, files: r.files, error: r.error.message } : { ...r.result, files: r.files }));
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return exitCode(report);
}

function render({ problems, failed, official, all }: ScanReport, opts: FormatOptions, noun: Noun = deps, where = (files: string[]) => files.join(', ')): string {
  const out: string[] = [];
  for (const r of problems) out.push(formatVerdict(r.result, { ...opts, from: where(r.files) }), '');
  for (const r of failed) {
    const why = r.error instanceof InputError ? r.error.message : `could not verify (${r.error.message})`;
    const at = where(r.files);
    out.push(`${c.red('error')}  ${r.input}${at ? ` ${c.dim(`(${at})`)}` : ''}: ${why}`, '');
  }
  if (official.length) {
    out.push(`${label({ verdict: 'VERIFIED_OFFICIAL' })}  ${noun(official.length)}`);
    const names = official.length <= LIST_OFFICIAL ? official.map((r) => displayPurl(r.result.subject)).join(', ') : '(--json lists them all)';
    out.push(c.dim(`  ${names}`), '');
  }

  const count = (a: Answer) => problems.filter((r) => answerFor(r.result) === a).length;
  const summary = [
    `${official.length} official`,
    `${count("CAN'T CONFIRM")} can't confirm`,
    `${count('NOT OFFICIAL')} not official`,
    `${count("DOESN'T EXIST")} don't exist`,
    // only skills can be these, so a dependency scan doesn't mention them
    ...(count('BLOCKED') ? [`${count('BLOCKED')} blocked`] : []),
    ...(count('NOT CHECKED') ? [`${count('NOT CHECKED')} not checked`] : []),
    ...(failed.length ? [`${failed.length} could not be checked`] : []),
  ];
  out.push(c.bold(`${all.length} checked: ${summary.join(', ')}`));
  return out.join('\n');
}
