import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, extname, join } from 'node:path';
import type { TrueOrigin } from '../core/engine.js';
import { actionFor, type Mode } from '../core/policy.js';
import { commandTargets, toolName } from '../integrations/commands.js';
import { installInputs } from '../integrations/manifests.js';
import { c, formatVerdict } from './format.js';

const CONCURRENCY = 6;

export interface InstallReview {
  checked: number;
  blocked: number;
  flagged: number;
  /** what to print, already formatted */
  lines: string[];
}

/** `trueorigin pip install requests` & co: check what would be installed, then run the command as normal */
export async function guardInstall(engine: TrueOrigin, argv: string[], mode: Mode): Promise<number> {
  const review = await reviewInstall(engine, argv, mode);
  if (review) {
    process.stderr.write(`${review.lines.join('\n')}\n`);
    if (review.blocked) return 1;
  }
  return run(argv);
}

/** undefined when the command doesn't install anything (npm run, pip list, ...) */
export async function reviewInstall(engine: TrueOrigin, argv: readonly string[], mode: Mode, cwd = process.cwd()): Promise<InstallReview | undefined> {
  const inputs = await installInputs(commandTargets(argv), cwd);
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
  if (blocked) lines.push(c.red(`Stopped before running ${argv[0]}. Run \`trueorigin check <name>\` for details, or retry without --block.`));
  return { checked: inputs.length, blocked, flagged, lines };
}

function run(argv: readonly string[]): Promise<number> {
  const [tool = '', ...args] = argv;
  return new Promise((resolve) => {
    const fail = (e: Error) => {
      process.stderr.write(`Could not run ${tool}: ${e.message}\n`);
      resolve(1);
    };
    let child: ChildProcess;
    try {
      child = start(tool, args);
    } catch (e) {
      return fail(e as Error);
    }
    child.on('error', fail);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

const NPM_CLI = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

// .cmd shims (pnpm, yarn) only run through cmd.exe, and shell: true passes args unquoted:
// `pnpm add lodash@>=4` would write to a file called =4. so quote them, and skip cmd for the rest.
function start(tool: string, args: readonly string[]): ChildProcess {
  if (process.platform !== 'win32') return spawn(tool, args, { stdio: 'inherit' });
  if (toolName(tool) === 'npm' && existsSync(NPM_CLI)) return spawn(process.execPath, [NPM_CLI, ...args], { stdio: 'inherit' });
  const bin = which(tool);
  if (!bin) throw new Error('not found on PATH');
  if (!/\.(?:cmd|bat)$/i.test(bin)) return spawn(bin, args, { stdio: 'inherit' });
  return spawn([bin, ...args].map(cmdQuote).join(' '), { stdio: 'inherit', shell: true });
}

// cmd.exe's own lookup, minus the current folder: a cloned repo could ship its own pip.cmd
function which(tool: string): string | undefined {
  if (/[\\/]/.test(tool)) return existsSync(tool) ? tool : undefined;
  const runnable = (ext: string) => /^\.(?:com|exe|bat|cmd)$/i.test(ext);
  const exts = runnable(extname(tool)) ? [''] : (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(runnable);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const ext of dir ? exts : []) {
      const path = join(dir.replace(/^"|"$/g, ''), tool + ext);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

// inside quotes cmd leaves & | < > ^ alone. " and % can't be made safe there, so refuse them.
export function cmdQuote(arg: string): string {
  if (/["%\r\n]/.test(arg)) throw new Error(`${JSON.stringify(arg)} can't be passed through cmd.exe safely, run it without trueorigin`);
  if (/^[\w.@/\\:=+,~-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`; // a trailing \ would escape the closing quote
}
