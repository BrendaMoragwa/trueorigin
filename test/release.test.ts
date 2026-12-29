// a version that is days old, a release that breaks with how the project signs its builds (docs/adr/0003
// step 3), and a repo check with github's api out of quota
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide } from '../src/core/rules.js';
import type { PackageFacts, RepoFacts, Subject } from '../src/core/types.js';
import { formatVerdict } from '../src/cli/format.js';
import { createTrueOrigin } from '../src/index.js';
import { claudeCodeHook } from '../src/integrations/claude-hook.js';
import { FakeHttp, manifest, router } from './helpers.js';

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const pkgSubject: Subject = { ecosystem: 'npm', name: 'pkg', input: 'pkg' };
const me = { owner: 'me', repo: 'pkg' };
const npm = (f: Partial<PackageFacts>): PackageFacts => ({ kind: 'package', registry: 'npm', manifest: 'package.json', exists: true, provenance: [], backlink: { status: 'none' }, errors: [], ...f });
const repo = (f: Partial<RepoFacts>): RepoFacts => ({ kind: 'github', exists: true, repo: me, attestedPackages: [], errors: [], ...f });
const official = { declaredRepo: me, backlink: { status: 'match' as const }, downloads: { count: 50_000, period: 'week' as const } };

describe('a version that is days old', () => {
  it('keeps the verdict and adds a word of caution beside it, not in the summary the agent is handed', () => {
    const d = decide(pkgSubject, npm({ ...official, version: '2.0.0', releasedAt: daysAgo(2), releaseAgeDays: 2 }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
    assert.equal(d.caution, 'Version "2.0.0" came out 2 days ago. If you don\'t need the newest one, an older version has had more eyes on it.');
    assert.equal(d.summary, 'Package and source repo point to each other.');
    assert.ok(d.evidence.some((e) => e.check === 'release' && e.result === 'warn' && /2 days ago/.test(e.detail)));
  });

  it('calls a version deps.dev has not listed yet what it is: minutes old', () => {
    const d = decide(pkgSubject, npm({ ...official, version: '2.0.0', releaseAgeDays: 0, releaseUnindexed: true }));
    assert.match(d.caution!, /^Version "2\.0\.0" came out within the last hour or so\./);
    assert.ok(d.evidence.some((e) => e.check === 'release' && /within the last hour or so: deps\.dev doesn't list it yet/.test(e.detail)));
  });

  it('says nothing extra about an older version, or about a fake', () => {
    assert.equal(decide(pkgSubject, npm({ ...official, version: '2.0.0', releasedAt: daysAgo(30), releaseAgeDays: 30 })).caution, undefined);
    const fake = decide(pkgSubject, npm({ version: '2.0.0', releasedAt: daysAgo(1), releaseAgeDays: 1, lookalike: { name: 'axios', downloads: { count: 1e8, period: 'week' } } }));
    assert.equal(fake.verdict, 'SUSPICIOUS');
    assert.equal(fake.caution, undefined);
  });

  it("is can't confirm when the versions before it were signed and this one isn't", () => {
    const d = decide(pkgSubject, npm({ ...official, version: '2.0.0', releasedAt: daysAgo(1), releaseAgeDays: 1, publishBreak: { lastSigned: '1.9.0' } }));
    assert.equal(d.verdict, 'UNKNOWN');
    assert.equal(d.strength, 'moderate');
    assert.match(d.summary, /^Earlier versions came with signed build provenance \(the last was "1\.9\.0"\) and this one doesn't\./);
    assert.match(d.summary, /Stay on "1\.9\.0"/);
    assert.equal(d.caution, undefined, 'the verdict is already about the new version');
    assert.ok(d.evidence.some((e) => e.check === 'provenance' && e.result === 'fail' && /^"1\.9\.0" and the versions around it had signed build provenance; this one has none$/.test(e.detail)));
  });
});

describe('release dates and provenance history (fake network)', () => {
  const signed = (repo: string) => ({ slsaProvenances: [{ sourceRepository: `https://github.com/${repo}`, verified: true }] });
  const pkg = 'registry.npmjs.org/pkg/latest';
  const versions = { 'api.deps.dev/v3/systems/npm/packages/pkg': { versions: [{ versionKey: { version: '1.9.0' }, publishedAt: daysAgo(40) }, { versionKey: { version: '2.0.0' }, publishedAt: daysAgo(2), isDefault: true }] } };
  const raw = { 'raw.githubusercontent.com/me/pkg/HEAD/package.json': { name: 'pkg' } };
  const check = (routes: Record<string, unknown>) => {
    const http = new FakeHttp(router(routes, { pkg: 50_000 }));
    return { http, v: createTrueOrigin({ http }).verify('pkg') };
  };

  it('flags a fresh version with no signed build after a signed one', async () => {
    const { v } = check({
      [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' },
      ...raw,
      ...versions,
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0': { publishedAt: daysAgo(2) },
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/1.9.0': { publishedAt: daysAgo(40), ...signed('me/pkg') },
    });
    const r = await v;
    assert.equal(r.verdict, 'UNKNOWN');
    assert.match(r.summary, /the last was "1\.9\.0"/);
  });

  it('is not fooled by a second unsigned version published right after the first', async () => {
    const burst = { 'api.deps.dev/v3/systems/npm/packages/pkg': { versions: [{ versionKey: { version: '1.9.0' }, publishedAt: daysAgo(40) }, { versionKey: { version: '2.0.0' }, publishedAt: daysAgo(2) }, { versionKey: { version: '2.0.1' }, publishedAt: daysAgo(1), isDefault: true }] } };
    const { v } = check({
      [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.1' },
      ...raw,
      ...burst,
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.1': { publishedAt: daysAgo(1) },
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0': { publishedAt: daysAgo(2) },
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/1.9.0': { publishedAt: daysAgo(40), ...signed('me/pkg') },
    });
    const r = await v;
    assert.equal(r.verdict, 'UNKNOWN');
    assert.match(r.summary, /the last was "1\.9\.0"/, 'compared with the settled version, not the one a day older');
  });

  it('compares stable versions with stable ones and pre-releases with pre-releases', async () => {
    const mixed = { 'api.deps.dev/v3/systems/npm/packages/pkg': { versions: [{ versionKey: { version: '1.9.0' }, publishedAt: daysAgo(40) }, { versionKey: { version: '2.0.0-rc.1' }, publishedAt: daysAgo(30) }] } };
    const history = { 'api.deps.dev/v3/systems/npm/packages/pkg/versions/1.9.0': { publishedAt: daysAgo(40), ...signed('me/pkg') }, 'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0-rc.1': { publishedAt: daysAgo(30) } };
    // the project never signed its pre-releases: a new unsigned one is its habit
    const rc = await check({ [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0-rc.2' }, ...raw, ...mixed, ...history, 'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0-rc.2': { publishedAt: daysAgo(1) } }).v;
    assert.equal(rc.verdict, 'LIKELY_OFFICIAL');
    // a stable one is held to the stable versions, whatever came out in between
    const stable = await check({ [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' }, ...raw, ...mixed, ...history, 'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0': { publishedAt: daysAgo(1) } }).v;
    assert.equal(stable.verdict, 'UNKNOWN');
    assert.match(stable.summary, /the last was "1\.9\.0"/);
  });

  it('treats a version deps.dev has not listed yet as new, which is when a stolen login is used', async () => {
    const known = { 'api.deps.dev/v3/systems/npm/packages/pkg': { versions: [{ versionKey: { version: '1.9.0' }, publishedAt: daysAgo(40), isDefault: true }] }, 'api.deps.dev/v3/systems/npm/packages/pkg/versions/1.9.0': { publishedAt: daysAgo(40), ...signed('me/pkg') } };
    const unsigned = await check({ [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' }, ...raw, ...known }).v;
    assert.equal(unsigned.verdict, 'UNKNOWN');
    assert.match(unsigned.summary, /the last was "1\.9\.0"/);
    // the registry already says it carries an attestation: nothing broke, it is only new
    const attested = await check({ [pkg]: { ...manifest('pkg', 'me/pkg', { dist: { attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/pkg@2.0.0' } } }), version: '2.0.0' }, ...raw, ...known }).v;
    assert.equal(attested.verdict, 'LIKELY_OFFICIAL');
    assert.match(attested.caution!, /within the last hour or so/);
    // a package deps.dev has never heard of says nothing about this version's age
    const unlisted = await check({ [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' }, ...raw }).v;
    assert.equal(unlisted.caution, undefined);
  });

  it('lets a fresh version through with a caution when it is signed like the ones before, and never looks back for an old one', async () => {
    const fresh = check({
      [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' },
      ...raw,
      ...versions,
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0': { publishedAt: daysAgo(2), ...signed('me/pkg') },
    });
    const r = await fresh.v;
    assert.equal(r.verdict, 'VERIFIED_OFFICIAL');
    assert.match(r.caution!, /came out 2 days ago/);
    assert.ok(!fresh.http.calls.includes('https://api.deps.dev/v3/systems/npm/packages/pkg'), 'signed: no need for the history');

    const old = check({ [pkg]: { ...manifest('pkg', 'me/pkg'), version: '1.9.0' }, ...raw, ...versions, 'api.deps.dev/v3/systems/npm/packages/pkg/versions/1.9.0': { publishedAt: daysAgo(40) } });
    const o = await old.v;
    assert.equal(o.verdict, 'LIKELY_OFFICIAL');
    assert.equal(o.caution, undefined);
    assert.ok(!old.http.calls.includes('https://api.deps.dev/v3/systems/npm/packages/pkg'), 'old: the history is never fetched');
  });

  it('the hook says nothing about a fresh official version: the note is for the person at the terminal', async () => {
    const routes = {
      [pkg]: { ...manifest('pkg', 'me/pkg'), version: '2.0.0' },
      ...raw,
      'api.deps.dev/v3/systems/npm/packages/pkg/versions/2.0.0': { publishedAt: daysAgo(1), ...signed('me/pkg') },
    };
    const engine = () => createTrueOrigin({ http: new FakeHttp(router(routes, { pkg: 50_000 })) });
    assert.equal(await claudeCodeHook(engine, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm i pkg' }, cwd: '.' }), undefined);
    const text = formatVerdict(await engine().verify('pkg'), { evidence: false });
    assert.match(text, /\n {2}Note: Version "2\.0\.0" came out yesterday\. If you don't need the newest one/);
  });
});

describe('a repo check with github out of quota', () => {
  it('says what could not be checked, and what could, instead of a bare cannot confirm', () => {
    const d = decide({ ecosystem: 'github', name: 'me/pkg', input: 'me/pkg' }, repo({ apiUnavailable: { found: true }, identity: { registry: 'npm', name: 'pkg', via: 'package.json', status: 'confirmed' }, stars: 10 }));
    assert.equal(d.verdict, 'UNKNOWN');
    assert.equal(d.summary, "GitHub's API limit was reached, so whether it's a fork, when it was created and who owns it couldn't be checked. What could be: npm \"pkg\" lists it as its source. Set GITHUB_TOKEN to raise the limit, or try again in an hour.");
    assert.ok(d.evidence.some((e) => e.check === 'github' && e.result === 'warn'));
    const bare = decide({ ecosystem: 'github', name: 'me/pkg', input: 'me/pkg' }, repo({ apiUnavailable: { found: false } }));
    assert.match(bare.summary, /so whether it exists, whether it's a fork/);
  });

  it('does not call a registry naming another repo an impersonation when the rename could not be followed', () => {
    const other = { owner: 'them', repo: 'pkg' };
    const d = decide({ ecosystem: 'github', name: 'me/pkg', input: 'me/pkg' }, repo({ apiUnavailable: { found: true }, identity: { registry: 'npm', name: 'pkg', via: 'package.json', status: 'denied', officialRepo: other, unresolved: true } }));
    assert.equal(d.verdict, 'UNKNOWN');
    assert.ok(d.evidence.some((e) => e.check === 'identity' && e.result === 'warn' && /under an earlier name was not checked/.test(e.detail)));
    // the same denial with the api there is what it always was
    const sure = decide({ ecosystem: 'github', name: 'me/pkg', input: 'me/pkg' }, repo({ identity: { registry: 'npm', name: 'pkg', via: 'package.json', status: 'denied', officialRepo: other } }));
    assert.equal(sure.verdict, 'IMPERSONATION');
  });

  it('falls back to codeload, deps.dev and the raw manifest (fake network)', async () => {
    const routes = {
      'api.github.com/repos/me/pkg': 403,
      'codeload.github.com/me/pkg/tar.gz/HEAD': 'not really a tarball',
      'raw.githubusercontent.com/me/pkg/HEAD/package.json': { name: 'pkg' },
      'registry.npmjs.org/pkg/latest': manifest('pkg', 'me/pkg'),
      'api.deps.dev/v3/projects/github.com%2Fme%2Fpkg': { starsCount: 12 },
    };
    const http = new FakeHttp(router(routes, { pkg: 50_000 }));
    const r = await createTrueOrigin({ http }).verify('https://github.com/me/pkg');
    assert.equal(r.verdict, 'UNKNOWN');
    assert.match(r.summary, /^GitHub's API limit was reached, so whether it's a fork/);
    assert.match(r.summary, /npm "pkg" lists it as its source/);
    assert.ok(r.evidence.some((e) => e.check === 'repo' && /12 stars/.test(e.detail)));
    assert.ok(!r.evidence.some((e) => e.check === 'lookup'), `no lookup errors expected: ${JSON.stringify(r.evidence)}`);

    const gone = await createTrueOrigin({ http: new FakeHttp(router({ 'api.github.com/repos/me/gone': 429 })) }).verify('https://github.com/me/gone');
    assert.equal(gone.verdict, 'NOT_FOUND');
  });

  it('still runs the name check, and says what it found without calling it a copy', async () => {
    const routes = {
      'api.github.com/repos/someone/axios': 403,
      'codeload.github.com/someone/axios/tar.gz/HEAD': 'tarball',
      'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
    };
    const r = await createTrueOrigin({ http: new FakeHttp(router(routes, { axios: 1e8 })) }).verify('https://github.com/someone/axios');
    // a rename can't be ruled out without the api, so it is a doubt in plain words, not a verdict
    assert.equal(r.verdict, 'UNKNOWN');
    assert.match(r.summary, /Its name is the same as npm "axios", whose source is listed as github\.com\/axios\/axios, so check that this is the repo you meant\./);
    assert.ok(r.evidence.some((e) => e.check === 'lookalike' && /Whether that is this repo under an earlier name was not checked/.test(e.detail)));
  });
});
