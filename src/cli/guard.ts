import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TrueOrigin } from '../core/engine.js';
import { actionFor, type Mode } from '../core/policy.js';
import { c, formatVerdict } from './format.js';
import { packageJsonInputs } from '../integrations/manifests.js';
import { CLEAN_INSTALL_COMMANDS, INSTALL_COMMANDS, installSpecs, specToInput } from '../integrations/npm-args.js';

const CONCURRENCY = 6;

export interface InstallReview {
  checked: number;
  blocked: number;
  flagged: number;
  /** what to print, already formatted */
  lines: string[];
}

/** `trueorigin npm <args>`: check what would be installed, then run npm as normal */
export async function guardNpm(engine: TrueOrigin, args: string[], mode: Mode): Promise<number> {
  const review = await reviewInstall(engine, args, mode);
  if (review) {
    process.stderr.write(`${review.lines.join('\n')}\n`);
    if (review.blocked) return 1;
  }
  return runNpm(args);
}

/** undefined when the npm command doesn't install anything (run, test, ...) */
export async function reviewInstall(engine: TrueOrigin, args: readonly string[], mode: Mode, cwd = process.cwd()): Promise<InstallReview | undefined> {
  const cmd = args[0] ?? '';
  const clean = CLEAN_INSTALL_COMMANDS.has(cmd);
  if (!clean && !INSTALL_COMMANDS.has(cmd)) return undefined;
  const specs = clean ? [] : installSpecs(args.slice(1));
  const inputs = specs.length ? unique(specs.map(specToInput)) : await packageJsonInputs(cwd);
  if (!inputs.length) return undefined;

  const results = await engine.verifyMany(inputs, CONCURRENCY);
  const lines = [c.dim(`trueorigin: checked ${inputs.length} source${inputs.length === 1 ? '' : 's'}`)];
  let blocked = 0;
  let flagged = 0;
  for (const [i, r] of results.entries()) {
    if (r instanceof Error) {
      flagged++;
      lines.push(`${c.yellow('warn')}  ${inputs[i]}: could not verify (${r.message})`);
      continue;
    }
    const action = actionFor(r.verdict, mode);
    if (action === 'allow') continue;
    if (action === 'block') blocked++;
    else flagged++;
    lines.push(formatVerdict(r, { evidence: false })); // keep install output short
  }

  lines.push(c.dim(`trueorigin: ${results.length - blocked - flagged} ok, ${flagged} warning(s), ${blocked} blocked`));
  if (blocked) lines.push(c.red('Install stopped. Run `trueorigin check <name>` for details, or retry without --block.'));
  return { checked: inputs.length, blocked, flagged, lines };
}

function unique(xs: (string | undefined)[]): string[] {
  return [...new Set(xs.filter((x): x is string => !!x))];
}

// on windows, run npm-cli.js through node directly when we can find it.
// shell: true would let cmd.exe re-parse the args.
function runNpm(args: string[]): Promise<number> {
  const npmCli = process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined;
  const child =
    npmCli && existsSync(npmCli)
      ? spawn(process.execPath, [npmCli, ...args], { stdio: 'inherit' })
      : spawn('npm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
  return new Promise((resolve) => {
    child.on('error', (e) => {
      process.stderr.write(`Failed to start npm: ${e.message}\n`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
