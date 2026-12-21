import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { reviewInstall } from '../src/cli/guard.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const raw = (repo: string, name: string) => ({ [`raw.githubusercontent.com/${repo}/HEAD/package.json`]: { name } });
const http = () =>
  new FakeHttp(
    router(
      {
        'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
        'registry.npmjs.org/axois/latest': manifest('axois', 'evil/axois'),
        ...raw('axios/axios', 'axios'),
        ...raw('evil/axois', 'axois'),
      },
      { axios: 1e8, axois: 20 },
    ),
  );

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe('install guard', () => {
  it('blocks a typosquat in block mode and lets the real one through', async () => {
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['install', 'axios', 'axois'], 'block');
    assert.equal(r?.checked, 2);
    assert.equal(r?.blocked, 1);
    assert.ok(r?.lines.some((l) => l.includes('Install stopped')));
  });

  it('only warns in warn mode', async () => {
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['i', '-D', 'axois'], 'warn');
    assert.equal(r?.blocked, 0);
    assert.equal(r?.flagged, 1);
  });

  it('ignores npm commands that do not install anything', async () => {
    assert.equal(await reviewInstall(createTrueOrigin({ http: http() }), ['run', 'build'], 'block'), undefined);
    assert.equal(await reviewInstall(createTrueOrigin({ http: http() }), ['install', './local-dir'], 'block'), undefined);
  });

  it('reads package.json for a bare `npm install` and for `npm ci`', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-guard-'));
    dirs.push(dir);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { axios: '^1.0.0', mylib: 'file:../mylib' }, devDependencies: { axois: '1.0.0' } }));
    for (const args of [['install'], ['ci']]) {
      const r = await reviewInstall(createTrueOrigin({ http: http() }), args, 'block', dir);
      assert.equal(r?.checked, 2, args[0]); // the file: dependency is local, nothing to check
      assert.equal(r?.blocked, 1, args[0]);
    }
  });
});
