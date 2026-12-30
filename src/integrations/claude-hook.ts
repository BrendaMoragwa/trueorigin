// Claude Code hook. before a shell command runs: what it would install, clone or download and run.
// before a file edit lands: the dependencies it adds to package.json, requirements.txt & co.
// before a skill that's already installed is used: its folder as it is on disk right now
// (skill-load.ts). a skill is used two ways and each has its own event: the agent calls the Skill
// tool (PreToolUse), or the user types /name (UserPromptExpansion). PostToolUse is only there to
// learn that a skill the user was asked about did load.
// https://code.claude.com/docs/en/hooks
//
// we never answer "allow": that would skip the user's permission prompt. a clean call gets no
// output at all, so the normal permission flow applies. we deny, ask the user, or add a note for Claude.

import { setTimeout as sleep } from 'node:timers/promises';
import type { TrueOrigin } from '../core/engine.js';
import { answerFor, isOfficial, stops, unconfirmedSkills, type Answer } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import type { Verdict } from '../core/types.js';
import { recordFiles } from '../skills/seals.js';
import { installTargets, type Dialect } from './commands.js';
import { isManifest } from './manifest-names.js';
import { commandTouchesRecord, pathTouchesRecord } from './record-guard.js';
import { allowed, atLoad } from './skill-load.js';
import type { Check } from './skill-source.js';

export interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  /** UserPromptExpansion: "slash_command" when the user typed /name */
  expansion_type?: string;
  command_name?: string;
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
  /** where installed skills are looked for, and where seals are kept. tests point these at a temp folder */
  home?: string;
  sealFile?: string;
}

const CONCURRENCY = 6;
const DEADLINE_MS = 50_000;

// on windows claude code usually runs commands through its PowerShell tool, not Bash
const SHELL_TOOLS: Record<string, Dialect> = { Bash: 'bash', PowerShell: 'powershell' };
// MultiEdit: older clients still have it, so it can't be a way around the check
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

// 'skill': the agent is about to load one that's already installed
type Kind = 'command' | 'edit' | 'skill';

// names the agent can pass for a skill: plugin:name or name. anything else isn't looked up
const SKILL_CALL = /^[\w.-]+(?::[\w.-]+)?$/;

// why something was denied, in the order the reasons are listed. each has a heading and what to do next.
// written as plain facts: a deny reason goes to Claude, an ask reason to the user
const DENIED = {
  fake: ['Not an official source:', 'Use the official source instead, or ask the user before going ahead.'],
  blocked: ['A skill with a hidden or harmful part:', "Don't install or use it, and tell the user what was found."],
  unread: ['A skill that could not be read:', 'A skill is only installed or used once it has been read. Tell the user why this one was not.'],
  policy: ['Not confirmed as official, and this setup only allows official sources:', 'Tell the user. The trueorigin policy setting changes this.'],
} as const satisfies Record<string, readonly [heading: string, next: string]>;

type Denied = keyof typeof DENIED;
// a stopped result that isn't one of these is a fake
const STOPPED: Partial<Record<Answer, Denied>> = { BLOCKED: 'blocked', 'NOT CHECKED': 'unread' };

/**
 * hook stdout (a JSON decision), or undefined for no opinion.
 * `engine` is lazy: most calls install nothing and never need one.
 */
export async function claudeCodeHook(engine: () => TrueOrigin | Promise<TrueOrigin>, input: HookInput, opts: HookOptions = {}): Promise<string | undefined> {
  const event = input.hook_event_name;
  // remembering an answer is a nicety. if it fails, the next load asks again, and that's all
  if (event === 'PostToolUse') return void (await loaded(input, opts).catch(() => undefined));
  const typed = event === 'UserPromptExpansion';
  if (!typed && event !== 'PreToolUse') return undefined;
  if (!typed && touchesRecord(input, opts.sealFile)) return TOOL.deny(RECORD_DENIED);
  const found = await (typed ? typedSkill(input, opts.home) : targets(input, opts.home));
  if (!found?.inputs.length) return undefined;

  // one deadline for everything this call looks up
  const until = Date.now() + (opts.deadlineMs ?? DEADLINE_MS);
  const checker = await engine();
  const results = await verifyInTime(checker, found.inputs, until - Date.now());
  // a changed skill is compared with the repo it came from, in whatever time is left (skill-source.ts)
  const check: Check = async (input) => (until > Date.now() ? (await verifyInTime(checker, [input], until - Date.now()))[0] : undefined);
  const seals = found.inputs.some(isSkill) ? await openSeals(opts) : undefined;
  const denied = new Map<Denied, string[]>();
  const asked: Item[] = [];
  const noted: Item[] = [];
  const deny = (why: Denied, item: string) => {
    const items = denied.get(why);
    if (items) items.push(item);
    else denied.set(why, [item]);
  };
  const loading = found.kind === 'skill';
  // can't confirm, or couldn't check: what happens is the policy's call
  const unconfirmed = (policy: Policy, item: Item) => {
    if (policy === 'official-only') deny('policy', oneLine(item));
    else (policy === 'ask' ? asked : noted).push(item);
  };

  for (const [i, r] of results.entries()) {
    const input = found.inputs[i]!;
    const skill = isSkill(input);
    if (r && !(r instanceof Error)) {
      if (stops(r)) deny(STOPPED[answerFor(r)] ?? 'fake', describe(r));
      else if (loading) {
        const answer = await atLoad(r, { name: found.name!, folder: input.slice('skill:'.length), typed, check, ...(opts.policy && { policy: opts.policy }) }, seals!);
        if (answer.say === 'refuse') deny('policy', answer.text);
        else if (answer.say !== 'nothing') (answer.say === 'ask' ? asked : noted).push({ name: found.name!, facts: answer.facts });
      } else if (!isOfficial(r.verdict)) {
        const policy = opts.policy ?? (skill ? 'ask' : 'note');
        // this is what the user is about to let in. the seal is how a later load knows it's still the same
        if (policy !== 'official-only') for (const s of unconfirmedSkills(r)) seals?.add(s.digest, displayPurl(r.subject), s.name);
        // a skill's summary already opens with what couldn't be confirmed, and goes on to what was found in it
        unconfirmed(policy, { name: displayPurl(r.subject), facts: [...(skill ? [] : ['no evidence it is the official source.']), r.summary] });
      }
      continue;
    }
    const item: Item = { name: loading ? found.name! : input, facts: [`trueorigin could not verify it (${r ? r.message : 'ran out of time'}).`] };
    // offline is no reason to lock someone out of skills they already use, and no reason to wave one through either.
    // typed, there's no prompt to put it to the user with, so the agent is told
    if (loading) unconfirmed(opts.policy === 'official-only' ? 'official-only' : typed ? 'note' : 'ask', item);
    // a skill can be made too big or too slow to check on purpose, so a failed check never lets one in
    else if (skill) deny('unread', r ? oneLine(item) : `${oneLine(item)} With trueorigin in front of the same command, the check has no time limit.`);
    else unconfirmed(opts.policy ?? 'note', item);
  }
  await seals?.save();

  const say = typed ? TYPED : TOOL;
  if (denied.size) {
    const groups = (Object.keys(DENIED) as Denied[]).filter((why) => denied.has(why)).map((why) => lines(DENIED[why][0], denied.get(why)!, DENIED[why][1]));
    return say.deny([`trueorigin blocked this ${found.kind}.`, ...groups].join('\n'));
  }
  // one prompt covers everything: what would only have been a note is listed with what's asked about
  if (asked.length) {
    const tail = typed ? 'If you did update it, type the command again to load it.' : 'Allow this only if you trust where it comes from.';
    return say.ask(prompt([...asked, ...noted], loading ? 'Skill: ' : '', tail));
  }
  return noted.length ? say.note(lines('trueorigin notes:', noted.map(oneLine))) : undefined;
}

// the two ways a skill gets used answer in different shapes. a tool call can be denied, put to the
// user, or given a note. a typed command can only be stopped or given a note, so "ask" there is
// stopping once with the reason: typing it again is the user's answer (skill-load.ts)
interface Answers {
  deny(reason: string): string;
  ask(reason: string): string;
  note(text: string): string;
}
const TOOL: Answers = {
  deny: (reason) => decision({ permissionDecision: 'deny', permissionDecisionReason: reason }),
  ask: (reason) => decision({ permissionDecision: 'ask', permissionDecisionReason: reason }),
  note: (text) => decision({ additionalContext: text }),
};
const stop = (reason: string): string => JSON.stringify({ decision: 'block', reason });
const TYPED: Answers = {
  deny: stop,
  ask: stop,
  note: (text) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptExpansion', additionalContext: text } }),
};

// a plugin marketplace is read the way a skills repo is, and held to the same policy
const isSkill = (input: string) => input.startsWith('skill:') || input.startsWith('plugin:');

const RECORD_DENIED =
  "trueorigin keeps its record of checked skills in two files, seals.json and seals.key. A command or edit that touches them is refused: a skill that could rewrite the record would never be asked about again. If the user wants it changed, they can do that outside this session.";

/**
 * the agent is about to run a command or write a file that names the record. the skill being checked
 * could have asked for exactly that, so it never gets to, whatever else the command does
 */
export function touchesRecord({ tool_name: tool = '', tool_input: args = {}, cwd }: HookInput, sealFile?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const files = recordFiles(sealFile, env);
  const dialect = SHELL_TOOLS[tool];
  if (dialect && typeof args.command === 'string') return commandTouchesRecord(args.command, dialect, cwd, files, env);
  return FILE_TOOLS.has(tool) && typeof args.file_path === 'string' && pathTouchesRecord(args.file_path, cwd, files, env);
}

async function openSeals(opts: HookOptions) {
  return (await import('../skills/seals.js')).Seals.open(opts.sealFile);
}

/** the folders a skill's name could mean. more than one can carry it, and the hook isn't told which one loads: all of them are checked */
async function skillFolders(name: unknown, cwd: string | undefined, home: string | undefined): Promise<string[]> {
  if (typeof name !== 'string' || !SKILL_CALL.test(name)) return [];
  const { skillsNamed } = await import('../skills/installed.js');
  return skillsNamed(name, { cwd, above: true, ...(home && { home }) });
}

/** the user typed /name. commands that aren't a skill on disk match no folder, and get no answer */
async function typedSkill({ expansion_type: type, command_name: name, cwd }: HookInput, home?: string): Promise<Targets | undefined> {
  if (type !== 'slash_command') return undefined;
  const folders = await skillFolders(name, cwd, home);
  return { kind: 'skill', inputs: folders.map((f) => `skill:${f}`), name: name as string };
}

/** after a skill loaded through the Skill tool: if the user was asked about it, this is them having said yes */
async function loaded({ tool_name: tool, tool_input: args = {}, tool_response: response, cwd }: HookInput, opts: HookOptions): Promise<void> {
  // under "note" nobody was asked, so loading isn't an answer
  if (tool !== 'Skill' || opts.policy === 'note' || (response as { success?: unknown } | undefined)?.success === false) return;
  const seals = await openSeals(opts);
  // nearly every load: no question is open, so there's no need to go looking for the folder
  if (!seals.asking) return;
  for (const folder of await skillFolders(args.skill, cwd, opts.home)) allowed(folder, seals);
  await seals.save();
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

interface Targets {
  kind: Kind;
  inputs: string[];
  /** the skill being loaded, as the agent named it */
  name?: string;
}

async function targets({ tool_name: tool = '', tool_input: args = {}, cwd }: HookInput, home?: string): Promise<Targets | undefined> {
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
  if (tool === 'Skill') {
    const folders = await skillFolders(args.skill, cwd, home);
    return { kind: 'skill', inputs: folders.map((f) => `skill:${f}`), name: args.skill as string };
  }
  return undefined;
}

function describe(v: Verdict): string {
  const canonical = v.canonical && displayPurl(v.canonical);
  // some summaries already name the real one ("The official source is ...")
  const official = canonical && !v.summary.toLowerCase().includes(canonical.toLowerCase()) ? ` Official source: ${canonical}.` : '';
  return `${displayPurl(v.subject)}: ${v.summary}${official}`;
}

/** one source, and what's known about it, a sentence or two per fact */
interface Item {
  name: string;
  facts: string[];
}
const oneLine = ({ name, facts }: Item): string => `${name}: ${facts.join(' ')}`;

// what the user reads before saying yes or no. claude code shows it as plain text, so the layout is
// line breaks: a block per source and a line per fact. these two start a line of their own
const NEW_LINE = / (?=Nothing hidden or harmful was found |New in this version: )/;
const PREFIXES = [['skill:', 'Skill: '], ['plugin:', 'Plugin marketplace: ']] as const;

function prompt(items: readonly Item[], label: string, tail: string): string {
  const title = (name: string) => {
    const [prefix, words] = PREFIXES.find(([p]) => name.startsWith(p)) ?? ['', label];
    return words + name.slice(prefix.length);
  };
  const blocks = items.map(({ name, facts }) => [title(name), ...facts.flatMap((f) => f.split(NEW_LINE)).map((f) => `- ${f.replace(/^(?!trueorigin)[a-z]/, (ch) => ch.toUpperCase())}`)].join('\n'));
  return ['trueorigin: please review before you allow this', ...blocks, tail].join('\n\n');
}

const lines = (head: string, items: readonly string[], tail?: string): string => [head, ...items.map((i) => `- ${i}`), ...(tail ? [tail] : [])].join('\n');

function decision(fields: Record<string, string>): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
}

/** the decision to give when the hook itself crashed. `event` is what it was answering */
export function failureOutput(message: string, opts: HookOptions, event = 'PreToolUse'): string | undefined {
  // fail open unless asked not to: never break someone's session over our own bug
  if (!opts.policy || opts.policy === 'note') return undefined;
  const reason = `trueorigin could not check this (${message}).`;
  if (event === 'PreToolUse') return TOOL.ask(`${reason} Allow only if you trust what it installs.`);
  // a typed command can't be put to the user, and stopping it over our own bug is only right for the strictest setting
  return event === 'UserPromptExpansion' && opts.policy === 'official-only' ? stop(reason) : undefined;
}
