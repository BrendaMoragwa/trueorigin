// typo checks for scoped npm names: the trick is a look-alike scope, not a look-alike name
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { neighbours } from '../src/core/similarity.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const TOP = 'raw.githubusercontent.com/wooorm/npm-high-impact/main/lib/top-download.js';
const topList = (...names: string[]) => ({ [TOP]: `export const topDownload = [\n${names.map((n) => `  '${n}',`).join('\n')}\n]\n` });
const popular = topList('@angular/core', '@angular/common', '@types/node', 'react');
const downloadsHost = (http: FakeHttp) => http.calls.filter((c) => c.includes('api.npmjs.org'));

describe('neighbours', () => {
  it('finds one-letter slips and decoys in a list', () => {
    const pool = new Set(['angular', 'types', 'babel']);
    assert.deepEqual(neighbours('angullar', pool), ['angular']);
    assert.deepEqual(neighbours('types-official', pool), ['types']);
    assert.deepEqual(neighbours('angular', pool), []);
  });
});

describe('scoped npm typos', () => {
  it('flags a look-alike scope and names the real package', async () => {
    const http = new FakeHttp(
      router({ ...popular, 'registry.npmjs.org/@angullar%2Fcore/latest': manifest('@angullar/core', 'evil/core') }, { '@angullar/core': 12, '@angular/core': 3_500_000 }),
    );
    const v = await createTrueOrigin({ http }).verify('@angullar/core');
    assert.equal(v.verdict, 'SUSPICIOUS');
    assert.equal(v.canonical, 'pkg:npm/%40angular/core');
  });

  it('leaves popular scopes alone: only the owner can publish there', async () => {
    const http = new FakeHttp(router({ ...popular, 'registry.npmjs.org/@angular%2Fcore/latest': manifest('@angular/core', 'angular/angular') }, { '@angular/core': 3_500_000 }));
    await createTrueOrigin({ http }).verify('@angular/core');
    assert.equal(downloadsHost(http).length, 1);
  });

  it('a scope that looks like nothing popular costs no extra requests', async () => {
    const http = new FakeHttp(router({ ...popular, 'registry.npmjs.org/@acme%2Futils/latest': manifest('@acme/utils') }, { '@acme/utils': 40 }));
    await createTrueOrigin({ http }).verify('@acme/utils');
    assert.equal(downloadsHost(http).length, 1);
  });

  it('treats a list that changed shape as a failure, not as "no popular scopes"', async () => {
    const http = new FakeHttp(router({ [TOP]: 'export const topDownload = []\n', 'registry.npmjs.org/@angullar%2Fcore/latest': manifest('@angullar/core') }, { '@angullar/core': 12, '@angular/core': 3_500_000 }));
    assert.equal((await createTrueOrigin({ http }).verify('@angullar/core')).verdict, 'UNKNOWN');
  });

  it('reads the list with either quote style', async () => {
    const http = new FakeHttp(
      router({ [TOP]: 'export const topDownload = ["@angular/core"]\n', 'registry.npmjs.org/@angullar%2Fcore/latest': manifest('@angullar/core') }, { '@angullar/core': 12, '@angular/core': 3_500_000 }),
    );
    assert.equal((await createTrueOrigin({ http }).verify('@angullar/core')).canonical, 'pkg:npm/%40angular/core');
  });

  it("can't confirm a scoped package when the popular list is down", async () => {
    const http = new FakeHttp((u) => (u.hostname === 'raw.githubusercontent.com' && u.pathname.includes('npm-high-impact') ? 503 : router({ 'registry.npmjs.org/@acme%2Futils/latest': manifest('@acme/utils') }, { '@acme/utils': 4e6 })(u)));
    assert.equal((await createTrueOrigin({ http }).verify('@acme/utils')).verdict, 'UNKNOWN');
  });
});

describe('npm typo checks for popular packages', () => {
  // the biggest bulk request: how many names one downloads call asked about
  const widest = (http: FakeHttp) => Math.max(...downloadsHost(http).map((c) => decodeURIComponent(c.split('/').pop()!).split(',').length));
  const pkgs = { 'registry.npmjs.org/lodahs/latest': manifest('lodahs', 'me/lodahs'), 'registry.npmjs.org/quiet-lib/latest': manifest('quiet-lib', 'me/quiet-lib') };

  it('matches a popular package against the top list instead of asking about every typo', async () => {
    const http = new FakeHttp(router({ ...topList('lodash', 'react'), ...pkgs }, { lodahs: 40_000, lodash: 2e8 }));
    const [r] = await createTrueOrigin({ http }).verifyMany(['lodahs']);
    assert.match((r as { summary: string }).summary, /typosquat of "lodash"/);
    assert.ok(widest(http) <= 2, `asked about ${widest(http)} names in one call`);
  });

  it('still asks about every candidate for a quiet package, and when the list is down', async () => {
    const quiet = new FakeHttp(router({ ...topList('lodash'), ...pkgs }, { 'quiet-lib': 5 }));
    await createTrueOrigin({ http: quiet }).verifyMany(['quiet-lib']);
    assert.ok(widest(quiet) > 50);
    const down = new FakeHttp((u) => (u.hostname === 'raw.githubusercontent.com' && u.pathname.includes('npm-high-impact') ? 404 : router(pkgs, { lodahs: 40_000, lodash: 2e8 })(u)));
    const [r] = await createTrueOrigin({ http: down }).verifyMany(['lodahs']);
    assert.match((r as { summary: string }).summary, /typosquat of "lodash"/);
    assert.ok(widest(down) > 50);
  });
});
