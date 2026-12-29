// plugin/ is what the claude directory installs: https://claude.com/docs/plugins/pre-submission-checklist
// its dist/ is build output (npm run build:plugin), so the checks on that part only run once it's built
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ALLOWED_HOSTS } from '../src/adapters/http.js';
import { POLICIES } from '../src/integrations/claude-hook.js';

// compiled to .test-build/test, two levels below the repo root
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = join(root, 'plugin');
const text = (path: string) => readFileSync(join(root, path), 'utf8');
const json = (path: string) => JSON.parse(text(path));

const pkg = json('package.json');
const plugin = json('plugin/.claude-plugin/plugin.json');
const market = json('.claude-plugin/marketplace.json');
const hooks = json('plugin/hooks/hooks.json');
const cli = '${CLAUDE_PLUGIN_ROOT}/dist/cli/index.js';
const built = existsSync(join(dir, 'dist/cli/index.js'));

const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));

describe('claude code plugin', () => {
  it('is versioned with the package, and the marketplace installs the plugin branch', () => {
    assert.equal(plugin.name, pkg.name);
    assert.equal(plugin.version, pkg.version);
    const entry = market.plugins.find((p: { name: string }) => p.name === pkg.name);
    assert.equal(entry.version, pkg.version);
    // the release workflow builds plugin/ and pushes it to that branch, so the build output isn't in git
    assert.deepEqual(entry.source, { source: 'github', repo: 'BrendaMoragwa/trueorigin', ref: 'plugin' });
    if (built) {
      assert.equal(json('plugin/package.json').version, pkg.version); // what `--version` prints
      assert.equal(json('plugin/package.json').type, 'module');
    }
  });

  it('runs the hook and the mcp server from a file inside the plugin, with plain arguments', () => {
    const [pre] = hooks.hooks.PreToolUse;
    const [post] = hooks.hooks.PostToolUse;
    const [typed] = hooks.hooks.UserPromptExpansion;
    assert.equal(pre.matcher, 'Bash|PowerShell|Write|Edit|MultiEdit|Skill'); // windows runs commands through PowerShell
    // only so it knows a skill it asked about did load. it never needs to see what a command printed
    assert.equal(post.matcher, 'Skill');
    // a skill the user types as /name never goes through the Skill tool. no matcher: skills can have any name
    assert.equal(typed.matcher, undefined);
    for (const entry of [pre, post, typed]) assert.deepEqual(entry.hooks.map((h: { command: string; args: string[] }) => [h.command, ...h.args]), [['node', cli, 'hook', 'claude-code']]);
    assert.deepEqual(plugin.mcpServers.check, { command: 'node', args: [cli, 'mcp'] });
  });

  it('declares, and documents, exactly the hosts the http client allows', () => {
    assert.deepEqual([...plugin.network.hosts].sort(), [...ALLOWED_HOSTS].sort());
    const readme = text('plugin/README.md');
    const privacy = text('PRIVACY.md');
    for (const host of ALLOWED_HOSTS) {
      assert.ok(readme.includes(`\`${host}\``), `plugin/README.md doesn't list ${host}`);
      assert.ok(privacy.includes(`\`${host}\``), `PRIVACY.md doesn't list ${host}`);
    }
  });

  it('has a policy setting, which reaches the hook as CLAUDE_PLUGIN_OPTION_POLICY', () => {
    const { policy } = plugin.userConfig;
    assert.equal(policy.type, 'string');
    assert.equal(policy.default, 'default');
    // every level the hook knows is on offer, and nothing it would ignore
    assert.deepEqual(policy.options, ['default', ...POLICIES]);
    for (const level of POLICIES) assert.ok(policy.description.includes(`${level}:`), `the description doesn't explain ${level}`);
  });

  it('meets the directory limits: readable code, no installs, small text files', () => {
    const all = files(dir);
    assert.ok(all.length <= 512);
    for (const f of all) {
      const rel = f.slice(dir.length + 1).replace(/\\/g, '/');
      assert.ok(statSync(f).size < 256 * 1024, `${rel} is over 256 KiB`);
      assert.doesNotMatch(rel, /(^|\/)(node_modules|package-lock\.json|bun\.lockb?|npm-shrinkwrap\.json)$|\.map$/, `${rel} isn't allowed`);
    }
    // the readme has to say what the plugin runs, sends and fetches, in at least 40 words
    assert.ok(text('plugin/README.md').replace(/```[\s\S]*?```/g, '').split(/\s+/).length >= 40);
    if (built) assert.ok(existsSync(join(dir, 'LICENSE')));
    assert.ok(plugin.privacyPolicyUrl && plugin.supportUrl);
  });
});
