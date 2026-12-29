// Claude Code PreToolUse hook. before a shell command runs: what it would install, clone or download
// and run. before a file edit lands: the dependencies it adds to package.json, requirements.txt & co.
// https://code.claude.com/docs/en/hooks
//
// we never answer "allow": that would skip the user's permission prompt. a clean call gets no
// output at all, so the normal permission flow applies. we deny, ask the user, or add a note for Claude.

import { setTimeout as sleep } from 'node:timers/promises';
import type { TrueOrigin } from '../core/engine.js';
import { answerFor, isOfficial, stops, type Answer } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import type { Verdict } from '../core/types.js';
import { installTargets, type Dialect } from './commands.js';
import { isManifest } from './manifest-names.js';

export interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

/** what to do about a source nobody can confirm: tell Claude, ask the user, or refuse */
export type Policy = 'note' | 'ask' | 'official-only';
export const POLICIES: readonly Policy[] = ['note', 'ask', 'official-only'];

export interface HookOptions {
  /**
   * unset: a skill asks, anything else gets a note. a skill is instructions the agent will follow,
   * and installing one is rare. a package nobody can confirm is most of npm
   */
  policy?: Policy;
  /** how long the checks get. claude code stops the hook at 60s and then says nothing, so we answer first */
  deadlineMs?: number;
}

const CONCURRENCY = 6;
const DEADLINE_MS = 50_000;

// on windows claude code usually runs commands through its PowerShell tool, not Bash
const SHELL_TOOLS: Record<string, Dialect> = { Bash: 'bash', PowerShell: 'powershell' };
// MultiEdit: older clients still have it, so it can't be a way around the check
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

type Kind = 'command' | 'edit';

// why something was denied, in the order the reasons are listed. each has a heading and what to do next.
// written as plain facts: a deny reason goes to Claude, an ask reason to the user
const DENIED = {
  fake: ['Not an official source:', 'Use the official source instead, or ask the user before going ahead.'],
  blocked: ['A skill with a hidden or harmful part:', 'Leave it uninstalled, and tell the user what was found.'],
  unread: ['A skill that could not be read:', 'A skill is only installed once it has been read. Tell the user why this one was not.'],
  policy: ['Not confirmed as official, and this setup only installs official sources:', 'Tell the user. The trueorigin policy setting changes this.'],
} as const satisfies Record<string, readonly [heading: string, next: string]>;

type Denied = keyof typeof DENIED;
// a stopped result that isn't one of these is a fake
const STOPPED: Partial<Record<Answer, Denied>> = { BLOCKED: 'blocked', 'NOT CHECKED': 'unread' };

/**
 * hook stdout (a JSON decision), or undefined for no opinion.
 * `engine` is lazy: most calls install nothing and never need one.
 */
export async function claudeCodeHook(engine: () => TrueOrigin | Promise<TrueOrigin>, input: HookInput, opts: HookOptions = {}): Promise<string | undefined> {
  if (input.hook_event_name !== 'PreToolUse') return undefined;
  const found = await targets(input);
  if (!found?.inputs.length) return undefined;

  const results = await verifyInTime(await engine(), found.inputs, opts.deadlineMs ?? DEADLINE_MS);
  const denied = new Map<Denied, string[]>();
  const asked: string[] = [];
  const noted: string[] = [];
  const deny = (why: Denied, item: string) => {
    const items = denied.get(why);
    if (items) items.push(item);
    else denied.set(why, [item]);
  };
  // can't confirm, or couldn't check: what happens is the policy's call
  const unconfirmed = (skill: boolean, item: string) => {
    const policy = opts.policy ?? (skill ? 'ask' : 'note');
    if (policy === 'official-only') deny('policy', item);
    else (policy === 'ask' ? asked : noted).push(item);
  };

  for (const [i, r] of results.entries()) {
    const input = found.inputs[i]!;
    const skill = input.startsWith('skill:');
    if (r && !(r instanceof Error)) {
      if (stops(r)) deny(STOPPED[answerFor(r)] ?? 'fake', describe(r));
      // a skill's summary already opens with what couldn't be confirmed, and goes on to what was found in it
      else if (!isOfficial(r.verdict)) unconfirmed(skill, `${displayPurl(r.subject)}: ${skill ? '' : 'no evidence it is the official source. '}${r.summary}`);
      continue;
    }
    const item = `${input}: trueorigin could not verify it (${r ? r.message : 'ran out of time'}).`;
    // a skill can be made too big or too slow to check on purpose, so a failed check never lets one in
    if (skill) deny('unread', r ? item : `${item} With trueorigin in front of the same command, the check has no time limit.`);
    else unconfirmed(false, item);
  }

  if (denied.size) {
    const groups = (Object.keys(DENIED) as Denied[]).filter((why) => denied.has(why)).map((why) => lines(DENIED[why][0], denied.get(why)!, DENIED[why][1]));
    return decision({ permissionDecision: 'deny', permissionDecisionReason: [`trueorigin blocked this ${found.kind}.`, ...groups].join('\n') });
  }
  // one prompt covers everything: what would only have been a note is listed with what's asked about
  if (asked.length) {
    return decision({ permissionDecision: 'ask', permissionDecisionReason: lines('trueorigin could not confirm these are official sources:', [...asked, ...noted], 'Allow only if you trust them.') });
  }
  return noted.length ? decision({ additionalContext: lines('trueorigin notes:', noted) }) : undefined;
}

/** results that landed in time. undefined = still running when time ran out */
async function verifyInTime(engine: TrueOrigin, inputs: string[], ms: number): Promise<(Verdict | Error | undefined)[]> {
  const out = new Array<Verdict | Error | undefined>(inputs.length);
  const all = engine.verifyMany(inputs, CONCURRENCY, (_done, _total, i, r) => (out[i] = r));
  // a real timer, cancelled when the check finishes. an unref'd one lets node exit early if the check
  // stalls with nothing else pending, and a hook that prints nothing reads as a pass
  const timer = new AbortController();
  try {
    await Promise.race([all, sleep(ms, undefined, { signal: timer.signal }).catch(() => undefined)]);
  } finally {
    timer.abort();
  }
  return out;
}

async function targets({ tool_name: tool = '', tool_input: args = {}, cwd }: HookInput): Promise<{ kind: Kind; inputs: string[] } | undefined> {
  const dialect = SHELL_TOOLS[tool];
  if (dialect && typeof args.command === 'string') {
    const t = installTargets(args.command, dialect);
    if (!t.inputs.length && !t.readsPackageJson && !t.requirementFiles.length) return undefined;
    // runs before every shell command: only load the file parsers when something gets installed
    const { installInputs } = await import('./manifests.js');
    return { kind: 'command', inputs: await installInputs(t, cwd) };
  }
  if (FILE_TOOLS.has(tool) && typeof args.file_path === 'string' && isManifest(args.file_path)) {
    const { addedDependencies } = await import('./edits.js');
    return { kind: 'edit', inputs: await addedDependencies(tool, args) };
  }
  return undefined;
}

function describe(v: Verdict): string {
  const canonical = v.canonical && displayPurl(v.canonical);
  // some summaries already name the real one ("The official source is ...")
  const official = canonical && !v.summary.toLowerCase().includes(canonical.toLowerCase()) ? ` Official source: ${canonical}.` : '';
  return `${displayPurl(v.subject)}: ${v.summary}${official}`;
}

const lines = (head: string, items: readonly string[], tail?: string): string => [head, ...items.map((i) => `- ${i}`), ...(tail ? [tail] : [])].join('\n');

function decision(fields: Record<string, string>): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
}

/** the decision to give when the hook itself crashed */
export function failureOutput(message: string, opts: HookOptions): string | undefined {
  // fail open unless asked not to: never break someone's session over our own bug
  if (!opts.policy || opts.policy === 'note') return undefined;
  return decision({ permissionDecision: 'ask', permissionDecisionReason: `trueorigin could not check this (${message}). Allow only if you trust what it installs.` });
}
