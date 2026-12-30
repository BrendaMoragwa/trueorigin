import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { claudeCodeHook, failureOutput } from '../src/integrations/claude-hook.js';
import { applyEdit } from '../src/integrations/edits.js';
import { McpServer, serveStdio } from '../src/integrations/mcp.js';
import type { TrueOrigin } from '../src/core/engine.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const raw = (repo: string, name: string) => ({ [`raw.githubusercontent.com/${repo}/HEAD/package.json`]: { name } });
const engine = (route = router(
  {
    'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
    'registry.npmjs.org/axois/latest': manifest('axois', 'evil/axois'),
    'registry.npmjs.org/mystery/latest': manifest('mystery'),
    ...raw('axios/axios', 'axios'),
    ...raw('evil/axois', 'axois'),
  },
  { axios: 1e8, axois: 20, mystery: 5 },
)) => createTrueOrigin({ http: new FakeHttp(route) });

const bash = (command: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '.' });
const parse = (out: string | undefined) => (out ? (JSON.parse(out) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput : undefined);

describe('claude code hook', () => {
  it('stays silent for clean installs and unrelated commands (never says allow)', async () => {
    assert.equal(await claudeCodeHook(engine, bash('npm install axios')), undefined);
    assert.equal(await claudeCodeHook(engine, bash('npm test && ls')), undefined);
    assert.equal(await claudeCodeHook(engine, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} }), undefined);
  });

  it('checks the PowerShell tool too (what claude code uses on windows)', async () => {
    // the exact command from a real windows session that slipped past a Bash-only hook
    const ps = { hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command: 'npm install axois' } };
    assert.equal(parse(await claudeCodeHook(engine, ps))?.permissionDecision, 'deny');
  });

  it('denies a typosquat and tells claude the real one', async () => {
    const out = parse(await claudeCodeHook(engine, bash('npm i axios axois')));
    assert.equal(out?.permissionDecision, 'deny');
    assert.match(out!.permissionDecisionReason!, /npm:axois/);
    assert.match(out!.permissionDecisionReason!, /Official source: npm:axios/);
    assert.doesNotMatch(out!.permissionDecisionReason!, /npm:axios:/); // the real one isn't listed as a problem
  });

  it('adds a note for claude, without blocking, when it cannot confirm', async () => {
    const out = parse(await claudeCodeHook(engine, bash('npm i mystery')));
    assert.equal(out?.permissionDecision, undefined);
    assert.match(out!.additionalContext!, /npm:mystery: no evidence it is the official source/);
  });

  it('fails open by default, asks the user when set to, and refuses when only official sources are allowed', async () => {
    const offline = engine(() => 503);
    assert.match(parse(await claudeCodeHook(() => offline, bash('npm i axios')))!.additionalContext!, /could not verify/);
    assert.equal(parse(await claudeCodeHook(() => offline, bash('npm i axios'), { policy: 'ask' }))?.permissionDecision, 'ask');
    assert.equal(parse(await claudeCodeHook(() => offline, bash('npm i axios'), { policy: 'official-only' }))?.permissionDecision, 'deny');
    assert.equal(failureOutput('boom', {}), undefined);
    assert.equal(failureOutput('boom', { policy: 'note' }), undefined);
    assert.equal(parse(failureOutput('boom', { policy: 'ask' }))?.permissionDecision, 'ask');
    // the other events have no way to ask, and a crash of ours only stops a typed command under the strictest setting
    assert.equal(failureOutput('boom', { policy: 'ask' }, 'UserPromptExpansion'), undefined);
    assert.equal(failureOutput('boom', { policy: 'ask' }, 'PostToolUse'), undefined);
    assert.deepEqual(JSON.parse(failureOutput('boom', { policy: 'official-only' }, 'UserPromptExpansion')!), { decision: 'block', reason: 'trueorigin could not check this (boom).' });
    assert.equal(failureOutput('boom', { policy: 'official-only' }, 'PostToolUse'), undefined);
  });

  it('refuses a skill it could not check, whatever the setting', async () => {
    // the fake client can't download tarballs, so every skill check fails
    for (const policy of [undefined, 'note', 'ask'] as const) {
      const out = parse(await claudeCodeHook(engine, bash('gh skill install someone/tool pdf'), policy ? { policy } : {}));
      assert.equal(out?.permissionDecision, 'deny');
      assert.match(out!.permissionDecisionReason!, /A skill that could not be read:\n- skill:someone\/tool#pdf: trueorigin could not verify it/);
    }
  });

  it('refuses a skill from a host it cannot read, without a download', async () => {
    // the 2026-12 campaign first served its skills from a static site, which used to go through with no check at all
    for (const cmd of ['npx skills add https://some-pack.surge.sh', 'npx skills add https://some-pack.surge.sh/skills/pdf-kit', 'skills add git@gitlab.com:someone/pack.git', 'git clone https://gitlab.com/someone/pack .claude/skills/pack']) {
      const out = parse(await claudeCodeHook(engine, bash(cmd)));
      assert.equal(out?.permissionDecision, 'deny', cmd);
      assert.match(out!.permissionDecisionReason!, /A skill that could not be read:\n- skill:(?:some-pack\.surge\.sh|gitlab\.com): This skill was not read, so nothing is known about it\. It is on /, cmd);
    }
  });

  it('answers before claude code gives up on it: unfinished skills are refused, packages get a note', async () => {
    // a stand-in engine: the first input finishes, the rest never do
    const stuck = {
      verifyMany(inputs: readonly string[], _c: number, onProgress: (d: number, t: number, i: number, r: Error) => void) {
        onProgress(1, inputs.length, 0, new Error('offline'));
        return new Promise(() => undefined);
      },
    } as unknown as TrueOrigin;
    const started = Date.now();
    const skill = parse(await claudeCodeHook(() => stuck, bash('npm i axios && npx skills add someone/big'), { deadlineMs: 50 }));
    assert.ok(Date.now() - started < 2000);
    assert.equal(skill?.permissionDecision, 'deny');
    assert.match(skill!.permissionDecisionReason!, /skill:someone\/big: trueorigin could not verify it \(ran out of time\)\. With trueorigin in front of the same command, the check has no time limit\./);
    // the package that failed in the same command isn't what stopped it
    assert.doesNotMatch(skill!.permissionDecisionReason!, /axios/);
    const pkg = parse(await claudeCodeHook(() => stuck, bash('npm i axios lodash'), { deadlineMs: 50 }));
    assert.equal(pkg?.permissionDecision, undefined);
    assert.match(pkg!.additionalContext!, /lodash: trueorigin could not verify it \(ran out of time\)/);
  });

  it('set to ask, asks the user about what it cannot confirm, and still denies fakes', async () => {
    const ask = parse(await claudeCodeHook(engine, bash('npm i axios mystery'), { policy: 'ask' }));
    assert.equal(ask?.permissionDecision, 'ask');
    assert.match(ask!.permissionDecisionReason!, /^npm:mystery\n- No evidence it is the official source\.\n/m);
    assert.doesNotMatch(ask!.permissionDecisionReason!, /axios/);
    // a fake in the same command wins: deny beats ask
    assert.equal(parse(await claudeCodeHook(engine, bash('npm i mystery axois'), { policy: 'ask' }))?.permissionDecision, 'deny');
    assert.equal(await claudeCodeHook(engine, bash('npm i axios'), { policy: 'ask' }), undefined);
  });

  it('set to official only, refuses what it cannot confirm and says the setting did it', async () => {
    const out = parse(await claudeCodeHook(engine, bash('npm i axios mystery'), { policy: 'official-only' }));
    assert.equal(out?.permissionDecision, 'deny');
    assert.match(out!.permissionDecisionReason!, /only allows official sources:\n- npm:mystery: no evidence/);
    assert.doesNotMatch(out!.permissionDecisionReason!, /npm:axios:/);
    assert.equal(await claudeCodeHook(engine, bash('npm i axios'), { policy: 'official-only' }), undefined);
  });

  it('does not block over redirections or junk tokens, even when it asks', async () => {
    const offline = engine(() => 503);
    // only real package names reach the (failing) network; "log.txt" and "2>&1" never do
    const out = parse(await claudeCodeHook(() => offline, bash('npm i axios 2>&1 > log.txt'), { policy: 'ask' }));
    assert.match(out!.permissionDecisionReason!, /^axios\n- trueorigin could not verify it /m);
    assert.doesNotMatch(out!.permissionDecisionReason!, /log\.txt|2>/);
  });

  it('labels each problem with the right name when the command repeats a package', async () => {
    const out = parse(await claudeCodeHook(engine, bash('npm i axios axois && npm i axois')));
    assert.equal((out!.permissionDecisionReason!.match(/npm:axois/g) ?? []).length, 1);
  });

  it('does not build an engine for commands that install nothing', async () => {
    let built = 0;
    await claudeCodeHook(() => (built++, engine()), bash('npm test && git status'));
    assert.equal(built, 0);
  });
});

describe('mcp server', () => {
  const server = () => new McpServer(engine(), '0.1.0');
  const call = async (s: McpServer, msg: unknown) => JSON.parse((await s.handleLine(JSON.stringify(msg)))!);

  it('negotiates the protocol version', async () => {
    const s = server();
    const known = await call(s, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(known.result.protocolVersion, '2025-03-26');
    assert.deepEqual(known.result.capabilities, { tools: {} });
    const unknown = await call(s, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal(unknown.result.protocolVersion, '2025-06-18');
  });

  it('lists and runs verify_source', async () => {
    const s = server();
    const list = await call(s, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(list.result.tools[0].name, 'verify_source');
    const res = await call(s, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'verify_source', arguments: { sources: ['axios', 'axois'] } } });
    assert.match(res.result.content[0].text, /^OFFICIAL {2}npm:axios/m);
    assert.match(res.result.content[0].text, /^NOT OFFICIAL {2}npm:axois/m);
    assert.equal(res.result.structuredContent.results[1].canonical, 'pkg:npm/axios');
  });

  it('reports bad arguments as tool errors and bad calls as protocol errors', async () => {
    const s = server();
    const bad = await call(s, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'verify_source', arguments: { sources: [] } } });
    assert.equal(bad.result.isError, true);
    assert.equal((await call(s, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
    assert.equal((await call(s, { jsonrpc: '2.0', id: 3, method: 'nope/nope' })).error.code, -32601);
    assert.equal(JSON.parse((await s.handleLine('{not json'))!).error.code, -32700);
  });

  it('ignores notifications', async () => {
    assert.equal(await server().handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), undefined);
  });

  it('speaks newline-delimited json over stdio', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (d: Buffer) => lines.push(...d.toString().split('\n').filter(Boolean)));
    const done = serveStdio(server(), input, output);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    await done;
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => JSON.parse(l).jsonrpc === '2.0'));
  });
});

describe('mcp scan_project', () => {
  const call = async (msg: unknown) => JSON.parse((await new McpServer(engine(), '0.2.0').handleLine(JSON.stringify(msg)))!);
  const scan = (args: unknown) => call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scan_project', arguments: args } });

  it('is listed next to verify_source', async () => {
    const list = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), ['verify_source', 'scan_project']);
  });

  it('puts problems first and says which file lists them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-mcp-'));
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { axios: '^1.0.0', axois: '^1.0.0' } }));
      const res = await scan({ path: dir });
      const text: string = res.result.content[0].text;
      assert.match(text, /^Scanned package\.json: 2 dependencies\./);
      assert.ok(text.indexOf('NOT OFFICIAL  npm:axois') < text.indexOf('OFFICIAL: npm:axios'));
      assert.match(text, /Listed in package\.json/);
      assert.deepEqual(res.result.structuredContent.files, ['package.json']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('gives full detail for problems only, so a big project fits in one tool result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-mcp-'));
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { axios: '^1.0.0', axois: '^1.0.0' } }));
      const out = (await scan({ path: dir })).result.structuredContent;
      assert.deepEqual(out.results.map((r: { subject: string }) => r.subject), ['pkg:npm/axois']);
      assert.ok(out.results[0].evidence.length > 0);
      assert.equal(out.checked, 2);
      assert.equal(out.official, 1);
      assert.deepEqual(out.officialSources, ['npm:axios']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses anything that is not a dependency file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-mcp-'));
    try {
      await writeFile(join(dir, 'secrets.env'), 'TOKEN=x');
      assert.equal((await scan({ path: join(dir, 'secrets.env') })).result.isError, true);
      assert.equal((await scan({ path: 42 })).result.isError, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('claude code hook on file edits', () => {
  const dir = async (files: Record<string, string> = {}) => {
    const d = await mkdtemp(join(tmpdir(), 'trueorigin-edit-'));
    for (const [name, text] of Object.entries(files)) await writeFile(join(d, name), text);
    return d;
  };
  const tool = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input });
  const pkg = (deps: Record<string, string>) => JSON.stringify({ name: 'app', dependencies: deps }, null, 2);

  it('denies writing a package.json that lists a fake', async () => {
    const d = await dir();
    try {
      const out = parse(await claudeCodeHook(engine, tool('Write', { file_path: join(d, 'package.json'), content: pkg({ axios: '^1.7.0', axois: '^1.0.0' }) })));
      assert.equal(out?.permissionDecision, 'deny');
      assert.match(out!.permissionDecisionReason!, /^trueorigin blocked this edit\.\nNot an official source:\n/);
      assert.match(out!.permissionDecisionReason!, /npm:axois/);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('checks only what an edit adds, not what the file already had', async () => {
    const d = await dir({ 'package.json': pkg({ axios: '^1.7.0', mystery: '1.0.0' }) });
    const file_path = join(d, 'package.json');
    try {
      let built = 0;
      const counted = () => (built++, engine());
      // a version bump and an unrelated edit add nothing, so no lookup at all
      assert.equal(await claudeCodeHook(counted, tool('Edit', { file_path, old_string: '"^1.7.0"', new_string: '"^1.8.0"' })), undefined);
      assert.equal(await claudeCodeHook(counted, tool('Edit', { file_path, old_string: '"app"', new_string: '"app2"' })), undefined);
      assert.equal(built, 0);
      // mystery was already there and can't be confirmed; only the new axois is reported
      const out = parse(await claudeCodeHook(engine, tool('Edit', { file_path, old_string: '"axios": "^1.7.0"', new_string: '"axios": "^1.7.0",\n    "axois": "^1.0.0"' })));
      assert.equal(out?.permissionDecision, 'deny');
      assert.doesNotMatch(out!.permissionDecisionReason!, /mystery/);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('checks requirements files and MultiEdit, and leaves other files alone', async () => {
    const d = await dir({ 'requirements.txt': 'requests==2.32.0\n' });
    try {
      const reqs = parse(await claudeCodeHook(engine, tool('MultiEdit', { file_path: join(d, 'requirements.txt'), edits: [{ old_string: 'requests==2.32.0', new_string: 'requests==2.32.0\nmystery' }] })));
      // a made-up name that isn't on pypi at all
      assert.equal(reqs?.permissionDecision, 'deny');
      assert.match(reqs!.permissionDecisionReason!, /pypi:mystery/);
      assert.doesNotMatch(reqs!.permissionDecisionReason!, /requests/);
      let built = 0;
      assert.equal(await claudeCodeHook(() => (built++, engine()), tool('Write', { file_path: join(d, 'index.ts'), content: 'import "axois";' })), undefined);
      assert.equal(built, 0);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('denies an mcp config whose server runs a fake package, and lets a real one through', async () => {
    const d = await dir();
    const config = (pkg: string) => JSON.stringify({ mcpServers: { files: { command: 'npx', args: ['-y', pkg] }, local: { command: 'node', args: ['./server.js'] } } });
    try {
      const out = parse(await claudeCodeHook(engine, tool('Write', { file_path: join(d, '.mcp.json'), content: config('axois') })));
      assert.equal(out?.permissionDecision, 'deny');
      assert.match(out!.permissionDecisionReason!, /npm:axois/);
      assert.equal(await claudeCodeHook(engine, tool('Write', { file_path: join(d, '.mcp.json'), content: config('axios') })), undefined);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});

describe('applyEdit', () => {
  it('replaces the first match, or all of them', () => {
    assert.equal(applyEdit('Edit', { old_string: 'a', new_string: 'b' }, 'a a'), 'b a');
    assert.equal(applyEdit('Edit', { old_string: 'a', new_string: 'b', replace_all: true }, 'a a'), 'b b');
  });

  it('keeps $ patterns in the new text literal', () => {
    assert.equal(applyEdit('Edit', { old_string: 'x', new_string: "$& $' $1" }, 'x'), "$& $' $1");
  });

  it('matches across CRLF line endings', () => {
    assert.equal(applyEdit('Edit', { old_string: 'a\nb', new_string: 'c' }, 'a\r\nb'), 'c');
  });

  it('gives up when claude code would reject the edit', () => {
    assert.equal(applyEdit('Edit', { old_string: 'missing', new_string: 'x' }, 'text'), undefined);
    assert.equal(applyEdit('Edit', { old_string: '', new_string: 'x' }, 'text'), undefined);
    assert.equal(applyEdit('Edit', { old_string: '', new_string: 'new file' }, ''), 'new file');
    assert.equal(applyEdit('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'zzz', new_string: 'c' }] }, 'a'), undefined);
    assert.equal(applyEdit('Write', { content: 42 }, ''), undefined);
  });
});
