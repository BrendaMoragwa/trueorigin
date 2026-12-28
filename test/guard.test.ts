import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cmdQuote, reviewInstall } from '../src/cli/guard.js';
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
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['npm', 'install', 'axios', 'axois'], 'block');
    assert.equal(r?.checked, 2);
    assert.equal(r?.blocked, 1);
    assert.ok(r?.lines.some((l) => l.includes('Stopped before running npm')));
  });

  it("won't install a skill it could not check, in any mode", async () => {
    // the fake client can't download tarballs
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['npx', 'skills', 'add', 'someone/tool'], 'warn');
    assert.equal(r?.blocked, 1);
    assert.ok(r?.lines.some((l) => l.includes('a skill could not be checked')));
  });

  it("won't install a skill from a host it can't read, in any mode", async () => {
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['npx', 'skills', 'add', 'https://some-pack.surge.sh'], 'warn');
    assert.equal(r?.blocked, 1);
    assert.ok(r?.lines.some((l) => /^NOT CHECKED {2}skill:some-pack\.surge\.sh$/.test(l.split('\n')[0]!)));
    assert.ok(r?.lines.some((l) => l.includes('a skill is only installed once it has been read')));
  });

  it('only warns in warn mode', async () => {
    const r = await reviewInstall(createTrueOrigin({ http: http() }), ['npm', 'i', '-D', 'axois'], 'warn');
    assert.equal(r?.blocked, 0);
    assert.equal(r?.flagged, 1);
  });

  it('ignores npm commands that do not install anything', async () => {
    assert.equal(await reviewInstall(createTrueOrigin({ http: http() }), ['npm', 'run', 'build'], 'block'), undefined);
    assert.equal(await reviewInstall(createTrueOrigin({ http: http() }), ['npm', 'install', './local-dir'], 'block'), undefined);
  });

  it('reads package.json for a bare `npm install` and for `npm ci`', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-guard-'));
    dirs.push(dir);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { axios: '^1.0.0', mylib: 'file:../mylib' }, devDependencies: { axois: '1.0.0' } }));
    for (const args of [['npm', 'install'], ['npm', 'ci'], ['npm.cmd', 'i']]) {
      const r = await reviewInstall(createTrueOrigin({ http: http() }), args, 'block', dir);
      assert.equal(r?.checked, 2, args[1]); // the file: dependency is local, nothing to check
      assert.equal(r?.blocked, 1, args[1]);
    }
  });

  // nothing below is on the fake network, so every name comes back as not existing
  const review = (argv: string[], cwd?: string) => reviewInstall(createTrueOrigin({ http: http() }), argv, 'block', cwd);

  it('checks pip, uv, cargo, dotnet and nuget installs too', async () => {
    const cases: [string[], number][] = [
      [['pip', 'install', 'reqeusts==2.32.3', '--upgrade'], 1],
      [['py', '-m', 'pip', 'install', 'flask', 'reqeusts'], 2],
      [['uv', 'add', 'reqeusts'], 1],
      [['cargo', 'add', 'serde@1.0.200', 'tokio', '--features', 'full'], 2],
      [['dotnet', 'add', 'App.csproj', 'package', 'Newtonsoft.Jsn', '--version', '13.0.3'], 1],
      [['nuget', 'install', 'Serilg'], 1],
    ];
    for (const [argv, n] of cases) {
      const r = await review(argv);
      assert.equal(r?.checked, n, argv.join(' '));
      assert.equal(r?.blocked, n, argv.join(' '));
      assert.ok(r?.lines.at(-1)?.includes(`running ${argv[0]}`), argv.join(' '));
    }
  });

  it('reads the files `pip install -r` names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trueorigin-guard-'));
    dirs.push(dir);
    await writeFile(join(dir, 'requirements.txt'), 'reqeusts==2.0.0\n-r dev.txt\n');
    await writeFile(join(dir, 'dev.txt'), 'pytset\n');
    assert.equal((await review(['pip', 'install', '-r', 'requirements.txt'], dir))?.checked, 2);
  });

  it('runs anything that installs nothing straight through', async () => {
    for (const argv of [['pip', 'list'], ['pip', 'install', '.'], ['cargo', 'build'], ['dotnet', 'restore'], ['git', 'status'], ['npm']]) {
      assert.equal(await review(argv), undefined, argv.join(' '));
    }
  });
});

describe('cmd.exe quoting', () => {
  it('leaves plain args alone and quotes the rest', () => {
    assert.equal(cmdQuote('install'), 'install');
    assert.equal(cmdQuote('@types/node@20.1.0'), '@types/node@20.1.0');
    assert.equal(cmdQuote('lodash@>=4 <5'), '"lodash@>=4 <5"');
    assert.equal(cmdQuote('a&b|c^d'), '"a&b|c^d"');
    assert.equal(cmdQuote(''), '""');
  });

  it('keeps a trailing backslash from eating the closing quote', () => {
    assert.equal(cmdQuote('C:\\Program Files\\x\\'), '"C:\\Program Files\\x\\\\"');
  });

  it("refuses what cmd.exe would expand or split", () => {
    for (const a of ['%PATH%', 'say "hi"', 'a\nb']) assert.throws(() => cmdQuote(a), /cmd\.exe/, a);
  });
});
