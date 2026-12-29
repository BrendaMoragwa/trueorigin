import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, extname, join } from 'node:path';
import type { TrueOrigin } from '../core/engine.js';
import { actionFor, unconfirmedSkills, unreviewable, type Mode } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import { commandTargets, pinSkillInstall, toolName } from '../integrations/commands.js';
import { installInputs } from '../integrations/manifests.js';
import { c, formatVerdict } from './format.js';

const CONCURRENCY = 6;

export interface InstallReview {
  checked: number;
  blocked: number;
  flagged: number;
  /** what to print, already formatted */
  lines: string[];
  /** commits the skills were checked at */
  commits: string[];
  /** skills going in that nobody could confirm, with what was checked to get each fingerprint */
  unconfirmed: { digest: string; name: string; from: string }[];
}

/** `trueorigin pip install requests` & co: check what would be installed, then run the command as normal */
export async function guardInstall(engine: TrueOrigin, argv: string[], mode: Mode): Promise<number> {
  const review = await reviewInstall(engine, argv, mode);
  if (review) {
    process.stderr.write(`${review.lines.join('\n')}\n`);
    if (review.blocked) return 1;
    await seal(review.unconfirmed);
  }
  // install the commit that was read, not whatever the branch points at a moment later
  const [commit, ...other] = review?.commits ?? [];
  const pinned = commit && !other.length ? pinSkillInstall(argv, commit) : undefined;
  if (pinned) process.stderr.write(`${c.dim(`trueorigin: installing commit ${commit!.slice(0, 12)}, the one that was checked`)}\n`);
  return run(pinned ?? argv);
}

/** undefined when the command doesn't install anything (npm run, pip list, ...) */
export async function reviewInstall(engine: TrueOrigin, argv: readonly string[], mode: Mode, cwd = process.cwd()): Promise<InstallReview | undefined> {
  const inputs = await installInputs(commandTargets(argv), cwd);
  if (!inputs.length) return undefined;

  const results = await engine.verifyMany(inputs, CONCURRENCY);
  const lines = [c.dim(`trueorigin: checked ${inputs.length} source${inputs.length === 1 ? '' : 's'}`)];
  let blocked = 0;
  let flagged = 0;
  // skills, stopped whatever the mode: the check failed, or it found one nobody can review
  let unchecked = 0;
  let unreviewed = 0;
  const commits = new Set<string>();
  const unconfirmed: InstallReview['unconfirmed'] = [];
  for (const [i, r] of results.entries()) {
    if (!(r instanceof Error) && r.commit) commits.add(r.commit);
    if (r instanceof Error) {
      // a skill can be made too big to check on purpose: one we couldn't read isn't installed
      if (/^(?:skill|plugin):/.test(inputs[i]!)) {
        unchecked++;
        lines.push(`${c.red('stop')}  ${inputs[i]}: could not check it (${r.message})`);
      } else {
        flagged++;
        lines.push(`${c.yellow('warn')}  ${inputs[i]}: could not verify (${r.message})`);
      }
      continue;
    }
    const action = actionFor(r, mode);
    if (action !== 'block') for (const s of unconfirmedSkills(r)) unconfirmed.push({ ...s, from: displayPurl(r.subject) });
    if (action === 'allow') {
      if (r.caution) lines.push(`${c.yellow('note')}  ${displayPurl(r.subject)}: ${r.caution}`);
      continue;
    }
    if (action === 'warn') flagged++;
    else if (unreviewable(r)) unreviewed++;
    else blocked++;
    lines.push(formatVerdict(r, { evidence: false })); // keep install output short
  }

  blocked += unchecked + unreviewed;
  lines.push(c.dim(`trueorigin: ${results.length - blocked - flagged} ok, ${flagged} warning(s), ${blocked} blocked`));
  // leaving --block off doesn't get a skill past these two, so they don't suggest it
  if (unreviewed) lines.push(c.red(`Stopped before running ${argv[0]}: a skill is only installed once it has been read, with nothing hidden or harmful in it. Run \`trueorigin check <name>\` for details.`));
  else if (unchecked) lines.push(c.red(`Stopped before running ${argv[0]}: a skill could not be checked. Try again later, or run ${argv[0]} yourself if you trust it.`));
  else if (blocked) lines.push(c.red(`Stopped before running ${argv[0]}. Run \`trueorigin check <name>\` for details, or retry without --block.`));
  return { checked: inputs.length, blocked, flagged, lines, commits: [...commits], unconfirmed };
}

/** so the hook can tell, when the agent loads one of these later, that it's still the files checked here */
async function seal(skills: InstallReview['unconfirmed']): Promise<void> {
  if (!skills.length) return;
  const seals = await (await import('../skills/seals.js')).Seals.open();
  for (const s of skills) seals.add(s.digest, s.from, s.name);
  await seals.save();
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
