// Claude Code PreToolUse hook. before a shell command runs: what it would install, clone or download
// and run. before a file edit lands: the dependencies it adds to package.json, requirements.txt & co.
// https://code.claude.com/docs/en/hooks
//
// we never answer "allow": that would skip the user's permission prompt. a clean call gets no
// output at all, so the normal permission flow applies. we deny, ask the user (strict), or add a note for Claude.
import { displayPurl } from '../core/purl.js';
import { installTargets } from './commands.js';
import { isManifest } from './manifest-names.js';
const RISKY = new Set(['SUSPICIOUS', 'IMPERSONATION', 'NOT_FOUND']);
const CONCURRENCY = 6;
// on windows claude code usually runs commands through its PowerShell tool, not Bash
const SHELL_TOOLS = { Bash: 'bash', PowerShell: 'powershell' };
// MultiEdit: older clients still have it, so it can't be a way around the check
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
// written as plain facts: a deny reason goes to Claude, an ask reason to the user
const BLOCKED = {
    command: 'trueorigin blocked this command because it would install, clone or run something that is not an official source:',
    edit: 'trueorigin blocked this edit because it adds a dependency that is not an official source:',
};
/**
 * hook stdout (a JSON decision), or undefined for no opinion.
 * `engine` is lazy: most calls install nothing and never need one.
 */
export async function claudeCodeHook(engine, input, opts = {}) {
    if (input.hook_event_name !== 'PreToolUse')
        return undefined;
    const found = await targets(input);
    if (!found?.inputs.length)
        return undefined;
    const results = await (await engine()).verifyMany(found.inputs, CONCURRENCY);
    const blocked = [];
    const unconfirmed = [];
    for (const [i, r] of results.entries()) {
        if (r instanceof Error)
            unconfirmed.push(`${found.inputs[i]}: trueorigin could not verify it (${r.message}).`);
        else if (RISKY.has(r.verdict))
            blocked.push(describe(r));
        else if (r.verdict === 'UNKNOWN')
            unconfirmed.push(`${displayPurl(r.subject)}: no evidence it is the official source. ${r.summary}`);
    }
    if (blocked.length) {
        return decision({ permissionDecision: 'deny', permissionDecisionReason: lines(BLOCKED[found.kind], blocked, 'Use the official source instead, or ask the user before going ahead.') });
    }
    if (!unconfirmed.length)
        return undefined;
    if (opts.strict) {
        return decision({ permissionDecision: 'ask', permissionDecisionReason: lines('trueorigin could not confirm these are official sources:', unconfirmed, 'Allow only if you trust them.') });
    }
    return decision({ additionalContext: lines('trueorigin notes:', unconfirmed) });
}
async function targets({ tool_name: tool = '', tool_input: args = {}, cwd }) {
    const dialect = SHELL_TOOLS[tool];
    if (dialect && typeof args.command === 'string') {
        const t = installTargets(args.command, dialect);
        if (!t.inputs.length && !t.readsPackageJson && !t.requirementFiles.length)
            return undefined;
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
function describe(v) {
    const canonical = v.canonical && displayPurl(v.canonical);
    // some summaries already name the real one ("The official source is ...")
    const official = canonical && !v.summary.toLowerCase().includes(canonical.toLowerCase()) ? ` Official source: ${canonical}.` : '';
    return `${displayPurl(v.subject)}: ${v.summary}${official}`;
}
const lines = (head, items, tail) => [head, ...items.map((i) => `- ${i}`), ...(tail ? [tail] : [])].join('\n');
function decision(fields) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
}
/** the decision to give when the hook itself crashed */
export function failureOutput(message, opts) {
    if (!opts.strict)
        return undefined; // fail open: never break someone's session over our own bug
    return decision({ permissionDecision: 'ask', permissionDecisionReason: `trueorigin could not check this (${message}). Allow only if you trust what it installs.` });
}
