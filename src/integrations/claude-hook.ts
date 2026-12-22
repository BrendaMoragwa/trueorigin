// Claude Code PreToolUse hook: check what a shell command would install, clone or download and run, before it runs.
// https://code.claude.com/docs/en/hooks
//
// we never answer "allow": that would skip the user's permission prompt. a clean command gets no
// output at all, so the normal permission flow applies. we only ever deny, or add a note for Claude.

import type { TrueOrigin } from '../core/engine.js';
import { displayPurl } from '../core/purl.js';
import type { Verdict } from '../core/types.js';
import { installTargets, type Dialect } from './commands.js';
import { installInputs } from './manifests.js';

export interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { command?: unknown };
  cwd?: string;
}

export interface HookOptions {
  /** deny when trueorigin itself fails (offline, rate limited). default: let the command through. */
  strict?: boolean;
}

const RISKY = new Set<Verdict['verdict']>(['SUSPICIOUS', 'IMPERSONATION', 'NOT_FOUND']);
const CONCURRENCY = 6;

// on windows claude code usually runs commands through its PowerShell tool, not Bash
const SHELL_TOOLS: Record<string, Dialect> = { Bash: 'bash', PowerShell: 'powershell' };

/**
 * hook stdout (a JSON decision), or undefined for no opinion.
 * `engine` is lazy: most commands install nothing and never need one.
 */
export async function claudeCodeHook(engine: () => TrueOrigin, input: HookInput, opts: HookOptions = {}): Promise<string | undefined> {
  const dialect = SHELL_TOOLS[input.tool_name ?? ''];
  if (input.hook_event_name !== 'PreToolUse' || !dialect || typeof input.tool_input?.command !== 'string') return undefined;

  const inputs = await installInputs(installTargets(input.tool_input.command, dialect), input.cwd);
  if (!inputs.length) return undefined;

  const results = await engine().verifyMany(inputs, CONCURRENCY);
  const blocked: string[] = [];
  const notes: string[] = [];

  for (const [i, r] of results.entries()) {
    if (r instanceof Error) {
      (opts.strict ? blocked : notes).push(`${inputs[i]}: trueorigin could not verify it (${r.message}).`);
    } else if (RISKY.has(r.verdict)) {
      blocked.push(describe(r));
    } else if (r.verdict === 'UNKNOWN') {
      notes.push(`${displayPurl(r.subject)}: no evidence it is the official source. ${r.summary}`);
    }
  }

  if (blocked.length) {
    // written as plain facts: this text goes to Claude as the reason the command was denied
    const reason = [
      'trueorigin blocked this command because it would install, clone or run something that is not an official source:',
      ...blocked.map((b) => `- ${b}`),
      'Use the official source instead, or ask the user before going ahead.',
    ].join('\n');
    return decision({ permissionDecision: 'deny', permissionDecisionReason: reason });
  }
  if (notes.length) return decision({ additionalContext: ['trueorigin notes:', ...notes.map((n) => `- ${n}`)].join('\n') });
  return undefined;
}

function describe(v: Verdict): string {
  const canonical = v.canonical && displayPurl(v.canonical);
  // some summaries already name the real one ("The official source is ...")
  const official = canonical && !v.summary.toLowerCase().includes(canonical.toLowerCase()) ? ` Official source: ${canonical}.` : '';
  return `${displayPurl(v.subject)}: ${v.summary}${official}`;
}

function decision(fields: Record<string, string>): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
}

/** the decision to give when the hook itself crashed */
export function failureOutput(message: string, opts: HookOptions): string | undefined {
  if (!opts.strict) return undefined; // fail open: never break someone's session over our own bug
  return decision({ permissionDecision: 'deny', permissionDecisionReason: `trueorigin could not check this command (${message}). Ask the user before going ahead.` });
}
