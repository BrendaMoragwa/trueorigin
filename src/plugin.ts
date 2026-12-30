// what the claude code plugin runs: the hook and the mcp server, without the rest of the cli.
// it never uses a github token: one that happens to be in the environment was put there for
// something else.
import { readFileSync } from 'node:fs';
import type { TrueOrigin } from './core/engine.js';
import { hookPolicy, runHook } from './cli/hook.js';

const { env } = process;

// loaded on demand, so the hook doesn't load the engine for every `ls`
const engine = async (): Promise<TrueOrigin> => (await import('./index.js')).createTrueOrigin();

const [mode] = process.argv.slice(2);
if (mode === 'hook') {
  await runHook(engine, hookPolicy(env.TRUEORIGIN_HOOK_POLICY ?? env.CLAUDE_PLUGIN_OPTION_POLICY));
} else if (mode === 'mcp') {
  const [{ McpServer, serveStdio }, e] = await Promise.all([import('./integrations/mcp.js'), engine()]);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  await serveStdio(new McpServer(e, version));
} else {
  process.stderr.write('usage: plugin.js hook | mcp\n');
  process.exitCode = 1;
}
