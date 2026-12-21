import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { installTargets, pipSpecToInput, splitCommands } from '../src/integrations/commands.js';

const inputs = (cmd: string) => installTargets(cmd).inputs;

describe('splitCommands', () => {
  it('splits on separators and respects quotes', () => {
    assert.deepEqual(splitCommands('cd app && npm i "left pad" ; echo done | cat'), [['cd', 'app'], ['npm', 'i', 'left pad'], ['echo', 'done'], ['cat']]);
    assert.deepEqual(splitCommands("echo 'a && b'"), [['echo', 'a && b']]);
  });
});

describe('installTargets', () => {
  it('npm, pnpm, yarn, bun', () => {
    assert.deepEqual(inputs('npm install axios zod@3.0.0 -D'), ['axios', 'zod@3.0.0']);
    assert.deepEqual(inputs('pnpm add react'), ['react']);
    assert.deepEqual(inputs('yarn add lodash'), ['lodash']);
    assert.deepEqual(inputs('bun add hono'), ['hono']);
  });

  it('bare installs read package.json instead', () => {
    for (const cmd of ['npm install', 'npm ci', 'npm clean-install', 'yarn', 'pnpm install', 'bun i']) {
      assert.equal(installTargets(cmd).readsPackageJson, true, cmd);
    }
  });

  it('npx and friends', () => {
    assert.deepEqual(inputs('npx -y create-vite@latest my-app'), ['create-vite@latest']);
    assert.deepEqual(inputs('npx --package=typescript tsc'), ['typescript']);
    assert.deepEqual(inputs('pnpm dlx shadcn init'), ['shadcn']);
  });

  it('pip, uv, poetry, python -m pip', () => {
    assert.deepEqual(inputs('pip install requests==2.31.0 "flask[async]>=3" -r reqs.txt'), ['pypi:requests==2.31.0', 'pypi:flask']);
    assert.deepEqual(inputs('python3 -m pip install numpy'), ['pypi:numpy']);
    assert.deepEqual(inputs('uv add httpx && uv pip install rich'), ['pypi:httpx', 'pypi:rich']);
    assert.deepEqual(inputs('poetry add django'), ['pypi:django']);
  });

  it('cargo', () => {
    assert.deepEqual(inputs('cargo add serde@1.0.200 tokio@1 --features full'), ['cargo:serde@1.0.200', 'cargo:tokio']);
    assert.deepEqual(inputs('cargo add --git https://github.com/serde-rs/serde'), ['https://github.com/serde-rs/serde']);
  });

  it('git clone and gh repo clone', () => {
    assert.deepEqual(inputs('git clone --depth 1 https://github.com/axios/axios.git'), ['https://github.com/axios/axios.git']);
    assert.deepEqual(inputs('gh repo clone axios/axios'), ['github:axios/axios']);
    assert.deepEqual(inputs('git clone https://gitlab.com/x/y'), []);
  });

  it('sees through prefixes and paths', () => {
    assert.deepEqual(inputs('sudo NODE_ENV=dev /usr/local/bin/npm.cmd i axios'), ['axios']);
  });

  it('ignores redirections (they are not package names)', () => {
    for (const cmd of ['npm i axios 2>&1', 'npm i axios > log.txt', 'npm i axios 2>/dev/null', 'npm i axios >>out.log 2>&1 | tee x', 'npm i axios < /dev/null']) {
      assert.deepEqual(inputs(cmd), ['axios'], cmd);
    }
    assert.deepEqual(inputs('pip install requests 1>pip.log'), ['pypi:requests']);
  });

  it('reads powershell commands too', () => {
    const ps = (cmd: string) => installTargets(cmd, 'powershell').inputs;
    assert.deepEqual(ps('npm install react-ai-chat-uix'), ['react-ai-chat-uix']);
    assert.deepEqual(ps('npm view axois 2>$null; npm i axois *>&1'), ['axois']);
    // backslash is a path separator in powershell, not an escape
    assert.deepEqual(ps('& "C:\\Program Files\\nodejs\\npm.cmd" install axois'), ['axois']);
    assert.deepEqual(ps('pip install "requests==2.31.0" | Out-Null'), ['pypi:requests==2.31.0']);
    // backtick is the escape: `" is a literal quote, not the end of a string
    assert.deepEqual(ps('npm i `"axios`"'), ['"axios"']);
  });

  it('leaves everything else alone', () => {
    for (const cmd of ['npm test', 'npm run build', 'ls -la', 'git status', 'cargo build', 'pip list', 'echo npm install axios']) {
      const t = installTargets(cmd);
      assert.deepEqual([t.inputs, t.readsPackageJson], [[], false], cmd);
    }
  });
});

describe('pipSpecToInput', () => {
  it('handles pep 508 specs, urls and local paths', () => {
    assert.equal(pipSpecToInput('requests'), 'pypi:requests');
    assert.equal(pipSpecToInput('requests==2.*'), 'pypi:requests'); // wildcard is a range, not a pin
    assert.equal(pipSpecToInput('git+https://github.com/psf/requests@v2.31.0'), 'https://github.com/psf/requests');
    for (const local of ['./pkg', '../x', 'dist/pkg.whl', 'pkg.tar.gz']) assert.equal(pipSpecToInput(local), undefined, local);
  });
});
