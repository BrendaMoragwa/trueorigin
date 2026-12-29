import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { installTargets } from '../src/integrations/commands.js';
import { claudeCodeHook } from '../src/integrations/claude-hook.js';
import { cargoDeps, packageJsonDeps, projectDependencies, pyprojectDeps, requirementsInputs } from '../src/integrations/manifests.js';
import { mcpServersIn } from '../src/integrations/mcp-config.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, router } from './helpers.js';

const dirs: string[] = [];
const project = async (files: Record<string, string>) => {
  const d = await mkdtemp(join(tmpdir(), 'trueorigin-scan-'));
  dirs.push(d);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(d, name, '..'), { recursive: true });
    await writeFile(join(d, name), text);
  }
  return d;
};
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe('package.json', () => {
  it('reads every dependency field and skips local paths', () => {
    const text = JSON.stringify({ dependencies: { axios: '^1.7.0', zod: '3.23.8' }, devDependencies: { local: 'file:../x', tool: 'github:me/tool' } });
    assert.deepEqual(packageJsonDeps(text), ['axios', 'zod@3.23.8', 'github:me/tool']);
    assert.deepEqual(packageJsonDeps('not json'), []);
  });
});

describe('requirements files', () => {
  it('handles comments, pins, markers, hashes, continuations, urls and -r includes', async () => {
    const dir = await project({
      'requirements.txt': [
        '# deps',
        'requests>=2.31  # http',
        'flask==3.0.3 ; python_version >= "3.8"',
        'numpy==2.1.0 \\',
        '    --hash=sha256:abc',
        'mylib @ git+https://github.com/me/mylib@v1',
        '-e git+https://github.com/me/editable.git#egg=editable',
        '-e .',
        '--index-url https://example.com/simple',
        '-r requirements/dev.txt',
      ].join('\n'),
      'requirements/dev.txt': 'pytest\n-r ../requirements.txt\n',
    });
    assert.deepEqual(await requirementsInputs(join(dir, 'requirements.txt')), [
      'pypi:requests',
      'pypi:flask==3.0.3',
      'pypi:numpy==2.1.0',
      'https://github.com/me/mylib',
      'https://github.com/me/editable.git#egg=editable',
      'pypi:pytest',
    ]);
  });

  it('never follows an include out of the project, or into a non-requirements file', async () => {
    const outside = await project({ 'secret.txt': 'leaked-token\n', id_rsa: 'AAAAB3NzaC1yc2E\n' });
    const dir = await project({ 'requirements.txt': `-r ${join(outside, 'secret.txt')}\n-r ../${outside.split(/[\\/]/).pop()}/secret.txt\n-r id_rsa\nrequests\n`, id_rsa: 'AAAAB3NzaC1yc2E\n' });
    assert.deepEqual(await requirementsInputs(join(dir, 'requirements.txt')), ['pypi:requests']);
  });
});

describe('pyproject.toml', () => {
  it('reads pep 621 and poetry dependencies', () => {
    const text = `
[project]
name = "app"
dependencies = [
  "requests[socks]>=2", # brackets inside strings
  'pydantic==2.9.2',
]
[project.optional-dependencies]
dev = ["pytest"]
[dependency-groups]
lint = ["ruff", { include-group = "dev" }]
[tool.poetry.dependencies]
python = "^3.10"
httpx = { version = "^0.27", extras = ["http2"] }
mylocal = { path = "../mylocal" }
forked = { git = "https://github.com/me/forked.git" }
`;
    assert.deepEqual(pyprojectDeps(text), ['pypi:requests', 'pypi:pydantic==2.9.2', 'pypi:pytest', 'pypi:ruff', 'pypi:httpx', 'https://github.com/me/forked.git']);
  });
});

describe('Cargo.toml', () => {
  it('reads every dependency table, follows renames and skips local crates', () => {
    const text = `
[package]
name = "app"
[dependencies]
serde = { version = "1", features = ["derive"] }
tokio = "1"
json = { package = "serde_json", version = "1" }
local = { path = "../local" }
shared = { workspace = true }
fork = { git = "https://github.com/me/fork" }
[target.'cfg(windows)'.dependencies]
winapi = "0.3"
[dev-dependencies.criterion]
version = "0.5"
`;
    assert.deepEqual(cargoDeps(text), ['cargo:serde', 'cargo:tokio', 'cargo:serde_json', 'https://github.com/me/fork', 'cargo:winapi', 'cargo:criterion']);
  });
});

describe('projectDependencies', () => {
  it('finds the manifests in a folder and says which file lists what', async () => {
    const dir = await project({ 'package.json': '{"dependencies":{"axios":"1"}}', 'requirements.txt': 'requests\n', 'requirements-dev.txt': 'requests\npytest\n', 'README.md': 'axios' });
    const { files, deps } = await projectDependencies(dir);
    assert.deepEqual(files, ['package.json', 'requirements-dev.txt', 'requirements.txt']);
    assert.deepEqual(deps.find((d) => d.input === 'pypi:requests')?.files, ['requirements-dev.txt', 'requirements.txt']);
  });

  it('only ever reads dependency files', async () => {
    const dir = await project({ 'notes.txt': 'requests\n' });
    await assert.rejects(projectDependencies(join(dir, 'notes.txt')), /Not a dependency file/);
    await assert.rejects(projectDependencies(dir), /No dependency files/);
    await assert.rejects(projectDependencies(join(dir, 'missing')), /No such file/);
  });

  it('reads the mcp servers a project configures, in the root file and the editor folders', async () => {
    const dir = await project({
      '.mcp.json': JSON.stringify({ mcpServers: { gh: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }, docs: { type: 'http', url: 'https://mcp.example.com/sse' } } }),
      '.cursor/mcp.json': JSON.stringify({ mcpServers: { py: { command: 'uvx', args: ['mcp-server-fetch'] } } }),
      '.vscode/mcp.json': JSON.stringify({ servers: { local: { command: 'node', args: ['server.js'] }, dev: { url: 'http://localhost:3000/mcp' } } }),
    });
    const { files, deps } = await projectDependencies(dir);
    // root files first, then the editor folders. relative() spells the separator the platform's way
    assert.deepEqual(files.map((f) => f.replaceAll('\\', '/')), ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json']);
    assert.deepEqual(deps.map((d) => d.input).sort(), ['@modelcontextprotocol/server-github', 'https://mcp.example.com', 'pypi:mcp-server-fetch']);
  });
});

describe('mcpServersIn', () => {
  it('turns each server into the package it runs or the site it is served from', () => {
    const text = JSON.stringify({
      mcpServers: {
        a: { command: 'npx', args: ['-y', '@scope/server@1.2.0', '--root', '.'] },
        b: { command: 'uvx', args: ['--from', 'mcp-server-git', 'mcp-server-git'] },
        c: { command: 'docker', args: ['run', '-i', 'ghcr.io/x/y'] },
        d: { url: 'https://mcp.notion.com/mcp' },
        e: { httpUrl: 'https://mcp.notion.com/sse' },
        f: { url: 'file:///tmp/sock' },
        g: 'not a server',
      },
    });
    assert.deepEqual(mcpServersIn(text), ['@scope/server@1.2.0', 'pypi:mcp-server-git', 'https://mcp.notion.com']);
    assert.deepEqual(mcpServersIn(JSON.stringify({ servers: { v: { command: 'pipx', args: ['run', 'ruff'] } } })), ['pypi:ruff']);
    assert.deepEqual(mcpServersIn('{"mcpServers":[]}'), []);
    assert.deepEqual(mcpServersIn('not json'), []);
  });
});

describe('pip install -r in the hook', () => {
  it('collects the files from the command', () => {
    assert.deepEqual(installTargets('pip install -r requirements.txt --requirement=dev.txt -rci.txt flask').requirementFiles, ['requirements.txt', 'dev.txt', 'ci.txt']);
    assert.deepEqual(installTargets('pip install -r requirements.txt').inputs, []);
  });

  it('denies an install whose requirements file has a typosquat', async () => {
    const dir = await project({ 'requirements.txt': 'reqeusts\n' });
    const engine = () =>
      createTrueOrigin({ http: new FakeHttp(router({ 'pypi.org/pypi/reqeusts/json': { info: { name: 'reqeusts', version: '1.0' } }, 'hugovk.dev/top-pypi-packages/top-pypi-packages.min.json': { rows: [{ project: 'requests', download_count: 1e9 }] } })) });
    const out = await claudeCodeHook(engine, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pip install -r requirements.txt' }, cwd: dir });
    assert.match(out ?? '', /"permissionDecision":"deny"/);
    assert.match(out ?? '', /pypi:reqeusts/);
  });
});
