// "did you mean" spelling, and older generations (beautifulsoup) not called typosquats
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, router } from './helpers.js';

const TOP_PYPI = 'hugovk.dev/top-pypi-packages/top-pypi-packages.min.json';
const pypi = (name: string, firstUpload: string) => ({
  [`pypi.org/pypi/${name}/json`]: { info: { name, version: '1.0' }, releases: { '1.0': [{ upload_time_iso_8601: firstUpload }] } },
});
const check = (routes: Record<string, unknown>, input: string) => createTrueOrigin({ http: new FakeHttp(router(routes)) }).verify(input);

describe('look-alike names', () => {
  it('suggests a crate by its real name, not the normalized one', async () => {
    const r = await check({ 'crates.io/api/v1/crates': { crates: [{ name: 'serde_json', recent_downloads: 5e8 }] } }, 'cargo:serde_jsno');
    assert.equal(r.verdict, 'NOT_FOUND');
    assert.match(r.summary, /Did you mean "serde_json"\?/);
    assert.equal(r.canonical, 'pkg:cargo/serde_json');
  });

  it('calls an older bare name the predecessor of its numbered successor, not a typosquat', async () => {
    const r = await check(
      { [TOP_PYPI]: { rows: [{ project: 'beautifulsoup4', download_count: 3e8 }] }, ...pypi('beautifulsoup', '2006-04-01T00:00:00Z'), ...pypi('beautifulsoup4', '2012-01-01T00:00:00Z') },
      'pypi:beautifulsoup',
    );
    assert.equal(r.verdict, 'UNKNOWN');
    assert.match(r.summary, /^An older package that came before "beautifulsoup4"\. Use "beautifulsoup4"/);
    assert.equal(r.canonical, 'pkg:pypi/beautifulsoup4');
  });

  it('still flags a bare name registered after the numbered one (a squat on jinja2 users typing jinja)', async () => {
    const r = await check(
      { [TOP_PYPI]: { rows: [{ project: 'jinja2', download_count: 1e9 }] }, ...pypi('jinja', '2020-06-01T00:00:00Z'), ...pypi('jinja2', '2008-07-01T00:00:00Z') },
      'pypi:jinja',
    );
    assert.equal(r.verdict, 'SUSPICIOUS');
    assert.match(r.summary, /Possible typosquat of "jinja2"/);
  });

  it("doesn't treat other near names as generations, or call them older without both dates", async () => {
    // requestz isn't requests plus a number
    const typo = await check({ [TOP_PYPI]: { rows: [{ project: 'requests', download_count: 1e9 }] }, ...pypi('requestz', '2001-01-01T00:00:00Z') }, 'pypi:requestz');
    assert.equal(typo.verdict, 'SUSPICIOUS');
    // the successor's age lookup failing leaves the typosquat answer in place
    const unknownAge = await check({ [TOP_PYPI]: { rows: [{ project: 'jinja2', download_count: 1e9 }] }, ...pypi('jinja', '2008-01-01T00:00:00Z') }, 'pypi:jinja');
    assert.equal(unknownAge.verdict, 'SUSPICIOUS');
  });
});
