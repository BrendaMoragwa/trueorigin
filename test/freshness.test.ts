// brand-new packages (made-up names someone registered) and repo takeovers (re-registered names)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide } from '../src/core/rules.js';
import type { PackageFacts, RepoFacts, Subject } from '../src/core/types.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const raw = (repo: string, name: string) => ({ [`raw.githubusercontent.com/${repo}/HEAD/package.json`]: { name } });
const verify = (routes: Record<string, unknown>, input: string, downloads: Record<string, number> = {}) => {
  const http = new FakeHttp(router(routes, downloads));
  return { http, v: createTrueOrigin({ http }).verify(input) };
};

const pkgSubject: Subject = { ecosystem: 'npm', name: 'pkg', input: 'pkg' };
const npm = (f: Partial<PackageFacts>): PackageFacts => ({ kind: 'package', registry: 'npm', manifest: 'package.json', exists: true, provenance: [], backlink: { status: 'none' }, errors: [], ...f });
const repo = (f: Partial<RepoFacts>): RepoFacts => ({ kind: 'github', exists: true, repo: { owner: 'bob', repo: 'tool' }, attestedPackages: [], errors: [], ...f });
const me = { owner: 'me', repo: 'pkg' };

describe('brand-new rule', () => {
  const fresh = { firstPublished: daysAgo(3), ageDays: 3, downloads: { count: 12, period: 'week' as const } };

  it('brand new with nothing backing it is NOT OFFICIAL', () => {
    const d = decide(pkgSubject, npm(fresh));
    assert.equal(d.verdict, 'SUSPICIOUS');
    assert.match(d.summary, /Brand new \(first published 3 days ago\)/);
  });

  it("brand new with a matching repo, or even a signed build, is only CAN'T CONFIRM", () => {
    assert.equal(decide(pkgSubject, npm({ ...fresh, declaredRepo: me, backlink: { status: 'match' } })).verdict, 'UNKNOWN');
    assert.equal(decide(pkgSubject, npm({ ...fresh, declaredRepo: me, provenance: [{ repo: me, verified: true }], backlink: { status: 'match' } })).verdict, 'UNKNOWN');
  });

  it('a new package that is already widely used is judged normally', () => {
    const d = decide(pkgSubject, npm({ ...fresh, downloads: { count: 50_000, period: 'week' }, declaredRepo: me, backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
  });

  it('an old quiet package is fine, and the evidence says how old', () => {
    const d = decide(pkgSubject, npm({ firstPublished: '2016-07-01T00:00:00.000Z', ageDays: 3800, declaredRepo: me, backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
    assert.ok(d.evidence.some((e) => e.check === 'age' && e.result === 'info' && /2016-07-01/.test(e.detail)));
  });

  it("can't confirm when the age lookup failed", () => {
    assert.equal(decide(pkgSubject, npm({ ageUnchecked: true, declaredRepo: me, provenance: [{ repo: me, verified: true }], backlink: { status: 'match' } })).verdict, 'UNKNOWN');
  });

  it('typosquats are still reported as typosquats', () => {
    const d = decide(pkgSubject, npm({ ...fresh, lookalike: { name: 'axios', downloads: { count: 1e8, period: 'week' } } }));
    assert.equal(d.canonical, 'pkg:npm/axios');
    assert.match(d.summary, /typosquat/);
  });
});

describe('brand-new packages (fake network)', () => {
  const helper = { 'registry.npmjs.org/react-form-helperz/latest': manifest('react-form-helperz') };

  it('npm: falls back to the registry when deps.dev has not indexed it yet', async () => {
    const { v } = verify({ ...helper, 'registry.npmjs.org/react-form-helperz': { time: { created: daysAgo(2) } } }, 'react-form-helperz', { 'react-form-helperz': 3 });
    const r = await v;
    assert.equal(r.verdict, 'SUSPICIOUS');
    assert.ok(r.evidence.some((e) => e.check === 'age' && e.result === 'warn'));
  });

  it('npm: uses deps.dev when it has the package', async () => {
    const { v, http } = verify({ ...helper, 'api.deps.dev/v3/systems/npm/packages/react-form-helperz': { versions: [{ publishedAt: daysAgo(5), isDefault: true }] } }, 'react-form-helperz', { 'react-form-helperz': 3 });
    assert.equal((await v).verdict, 'SUSPICIOUS');
    assert.ok(!http.calls.includes('https://registry.npmjs.org/react-form-helperz'), 'skips the big packument');
  });

  it('popular packages never pay for the age lookup', async () => {
    // deps.dev dates the version, as it does for anything older than a few minutes
    const dated = { 'api.deps.dev/v3/systems/npm/packages/axios/versions/1.0.0': { publishedAt: daysAgo(400) } };
    const { v, http } = verify({ 'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'), ...raw('axios/axios', 'axios'), ...dated }, 'axios', { axios: 1e8 });
    assert.equal((await v).verdict, 'LIKELY_OFFICIAL');
    assert.ok(!http.calls.some((c) => /deps\.dev\/v3\/systems\/npm\/packages\/axios$/.test(c) || c === 'https://registry.npmjs.org/axios'));
  });

  it('pypi: reads the first upload from the release files', async () => {
    const { v } = verify(
      { 'pypi.org/pypi/langchain-helperz/json': { info: { name: 'langchain-helperz', version: '0.1' }, releases: { '0.1': [{ upload_time_iso_8601: daysAgo(1) }] } } },
      'pypi:langchain-helperz',
    );
    const r = await v;
    assert.equal(r.verdict, 'SUSPICIOUS');
    assert.match(r.summary, /first published yesterday/);
  });

  it('crates.io: uses the crate creation date', async () => {
    const { v } = verify({ 'crates.io/api/v1/crates/serde-helperz': { crate: { name: 'serde-helperz', max_version: '0.1.0', created_at: daysAgo(0) } } }, 'cargo:serde-helperz');
    assert.match((await v).summary, /first published today/);
  });

  it("an age lookup that errors gives CAN'T CONFIRM, not official", async () => {
    const http = new FakeHttp((u) =>
      u.pathname === '/react-form-helperz' || u.hostname === 'api.deps.dev'
        ? 503
        : router({ 'registry.npmjs.org/react-form-helperz/latest': manifest('react-form-helperz', 'me/rfh'), ...raw('me/rfh', 'react-form-helperz') }, { 'react-form-helperz': 3 })(u),
    );
    assert.equal((await createTrueOrigin({ http }).verify('react-form-helperz')).verdict, 'UNKNOWN');
  });
});

describe('repo takeover rule', () => {
  const takeover = { registry: 'npm' as const, name: 'tool', released: '2020-03-01T00:00:00.000Z' };

  it('beats a confirmed registry link and old signed builds', () => {
    const d = decide({ ecosystem: 'github', name: 'bob/tool', input: 'bob/tool' }, repo({ takeover, attestedPackages: ['npm:tool'], identity: { registry: 'npm', name: 'tool', via: 'repo name', status: 'confirmed' } }));
    assert.equal(d.verdict, 'SUSPICIOUS');
    assert.match(d.summary, /someone else took over the name/);
    assert.ok(!d.evidence.some((e) => e.result === 'pass' && e.check === 'identity'));
  });

  it("can't confirm a vouched-for repo when the takeover check failed", () => {
    const d = decide({ ecosystem: 'github', name: 'bob/tool', input: 'bob/tool' }, repo({ takeoverUnchecked: true, identity: { registry: 'npm', name: 'tool', via: 'repo name', status: 'confirmed' } }));
    assert.equal(d.verdict, 'UNKNOWN');
  });
});

describe('repo takeovers (fake network)', () => {
  const ghRepo = (created: string) => ({ full_name: 'bob/tool', fork: false, language: 'JavaScript', stargazers_count: 3, created_at: created, owner: { type: 'User' } });
  const npmTool = {
    'registry.npmjs.org/tool/latest': manifest('tool', 'bob/tool', { version: '2.4.0' }),
    'api.deps.dev/v3/systems/npm/packages/tool/versions/2.4.0': { publishedAt: '2020-03-01T00:00:00Z' },
  };

  it('npm package last released in 2020, repo created this year: taken over', async () => {
    const { v } = verify({ ...npmTool, 'api.github.com/repos/bob/tool': ghRepo(daysAgo(40)), ...raw('bob/tool', 'tool') }, 'https://github.com/bob/tool');
    const r = await v;
    assert.equal(r.verdict, 'SUSPICIOUS');
    assert.ok(r.evidence.some((e) => e.check === 'takeover' && /2020-03-01/.test(e.detail)));
  });

  it('the same package and an original repo from 2018 is fine', async () => {
    const { v } = verify({ ...npmTool, 'api.github.com/repos/bob/tool': ghRepo('2018-01-01T00:00:00Z'), ...raw('bob/tool', 'tool') }, 'https://github.com/bob/tool');
    assert.equal((await v).verdict, 'LIKELY_OFFICIAL');
  });

  it('allows a package published a little before its repo existed', async () => {
    const routes = { ...npmTool, 'api.deps.dev/v3/systems/npm/packages/tool/versions/2.4.0': { publishedAt: daysAgo(50) }, 'api.github.com/repos/bob/tool': ghRepo(daysAgo(40)) };
    assert.equal((await verify(routes, 'https://github.com/bob/tool').v).verdict, 'LIKELY_OFFICIAL');
  });

  it('pypi dates come straight from the registry response', async () => {
    const { v } = verify(
      {
        'api.github.com/repos/bob/tool': { ...ghRepo(daysAgo(10)), language: 'Python' },
        'pypi.org/pypi/tool/json': { info: { name: 'tool', version: '1.0', project_urls: { Source: 'https://github.com/bob/tool' } }, urls: [{ upload_time_iso_8601: '2019-05-05T00:00:00Z' }] },
      },
      'https://github.com/bob/tool',
    );
    assert.equal((await v).verdict, 'SUSPICIOUS');
  });

  it('old signed builds do not vouch for whoever holds the name now', async () => {
    const { v } = verify(
      {
        'api.github.com/repos/bob/tool': ghRepo(daysAgo(10)),
        'api.deps.dev/v3/projects/github.com%2Fbob%2Ftool:packageversions': { versions: [{ versionKey: { system: 'NPM', name: 'tool' }, relationProvenance: 'SLSA_ATTESTATION' }] },
        'api.deps.dev/v3/systems/npm/packages/tool': { versions: [{ publishedAt: '2021-01-01T00:00:00Z' }, { publishedAt: '2022-06-01T00:00:00Z', isDefault: true }] },
      },
      'https://github.com/bob/tool',
    );
    const r = await v;
    assert.equal(r.verdict, 'SUSPICIOUS');
    assert.ok(r.evidence.some((e) => e.check === 'takeover' && /2022-06-01/.test(e.detail)));
  });
});
