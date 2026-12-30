import { claudeCodeHook, failureOutput, POLICIES } from '../integrations/claude-hook.js';
/** what a policy setting means. unset and the plugin's "default" both leave it to the hook */
export function hookPolicy(setting) {
    const value = setting?.trim().toLowerCase();
    if (!value || value === 'default')
        return {};
    const policy = POLICIES.find((p) => p === value);
    // a typo in a stricter setting shouldn't quietly relax it, so a value we don't know asks
    if (!policy)
        process.stderr.write(`trueorigin hook: unknown policy "${value}", asking instead. Use ${POLICIES.join(', ')}.\n`);
    return { policy: policy ?? 'ask' };
}
// always exits 0: exit 2 or a crash would read as a block (or a hook error) to Claude Code.
// the actual decision goes in the JSON on stdout.
export async function runHook(engine, opts) {
    let out;
    let event;
    try {
        const input = JSON.parse(await readStdin());
        event = input.hook_event_name;
        out = await claudeCodeHook(engine, input, opts);
    }
    catch (e) {
        process.stderr.write(`trueorigin hook: ${e instanceof Error ? e.message : String(e)}\n`);
        out = failureOutput(e instanceof Error ? e.message : 'unexpected error', opts, event);
    }
    // a check past the deadline may still be downloading: exit once the answer is out, not when it ends
    await new Promise((done) => process.stdout.write(out ? `${out}\n` : '', () => done()));
    process.exit(0);
}
async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}
