// the claude code plugin is the npm package itself, so its manifests have to agree with package.json
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ALLOWED_HOSTS } from '../src/adapters/http.js';

// compiled to .test-build/test, two levels below the repo root
const root = new URL('../../', import.meta.url);
const json = (path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

const pkg = json('package.json');
const plugin = json('.claude-plugin/plugin.json');
const market = json('.claude-plugin/marketplace.json');
const hooks = json('hooks/hooks.json');

const ROOT = '${CLAUDE_PLUGIN_ROOT}/';
const shipped = (path: string) => pkg.files.some((f: string) => path === f || path.startsWith(`${f}/`));

describe('claude code plugin', () => {
  it('is versioned with the package, and the marketplace pins that exact release', () => {
    assert.equal(plugin.name, pkg.name);
    assert.equal(plugin.version, pkg.version);
    const entry = market.plugins.find((p: { name: string }) => p.name === pkg.name);
    assert.deepEqual(entry.source, { source: 'npm', package: pkg.name, version: pkg.version });
  });

  it('declares exactly the hosts the http client allows', () => {
    assert.deepEqual([...plugin.network.hosts].sort(), [...ALLOWED_HOSTS].sort());
  });

  it('runs the hook and the mcp server from the cli the package ships', () => {
    const bin = `${ROOT}${pkg.bin.trueorigin}`;
    const [pre] = hooks.hooks.PreToolUse;
    assert.equal(pre.matcher, 'Bash|PowerShell|Write|Edit|MultiEdit'); // windows runs commands through PowerShell
    assert.deepEqual(pre.hooks.map((h: { command: string; args: string[] }) => [h.command, ...h.args]), [['node', bin, 'hook', 'claude-code']]);
    assert.deepEqual(plugin.mcpServers.trueorigin, { command: 'node', args: [bin, 'mcp'] });
  });

  it('has a strict setting, which reaches the hook as CLAUDE_PLUGIN_OPTION_STRICT', () => {
    assert.equal(plugin.userConfig.strict.type, 'boolean');
    assert.equal(plugin.userConfig.strict.default, false);
  });

  it('ships every file the plugin points at', () => {
    for (const path of ['.claude-plugin/plugin.json', 'hooks/hooks.json', plugin.icon.replace(/^\.\//, ''), pkg.bin.trueorigin]) {
      assert.ok(shipped(path), `${path} is not in package.json "files"`);
    }
  });
});
