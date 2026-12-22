// false alarms that scanning lockfiles turned up: packages that share a repo with a bigger one
// (regex-syntax, undici-types), and repos that were renamed (dulwich/dulwich -> jelmer/dulwich)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide } from '../src/core/rules.js';
import type { PackageFacts, Subject } from '../src/core/types.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const subject: Subject = { ecosystem: 'npm', name: 'pkg', input: 'pkg' };
const repo = { owner: 'nodejs', repo: 'undici' };
const npm = (f: Partial<PackageFacts>): PackageFacts => ({ kind: 'package', registry: 'npm', manifest: 'package.json', exists: true, provenance: [], backlink: { status: 'none' }, errors: [], declaredRepo: repo, ...f });
const borrowing = { status: 'mismatch' as const, claimedName: 'undici', confirmed: true };

describe('monorepo siblings (rules)', () => {
  it('same owners as the package the repo belongs to: official', () => {
    const d = decide(subject, npm({ backlink: { ...borrowing, sameOwner: true } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
    assert.match(d.summary, /Part of the "undici" project/);
  });

  it('a build signed from that repo: official', () => {
    assert.equal(decide(subject, npm({ backlink: borrowing, provenance: [{ repo, verified: true }] })).verdict, 'VERIFIED_OFFICIAL');
  });

  it('different owners: impersonation, strongly', () => {
    const d = decide(subject, npm({ backlink: { ...borrowing, sameOwner: false } }));
    assert.equal(d.verdict, 'IMPERSONATION');
    assert.equal(d.strength, 'strong');
  });

  it("owners unknown: still impersonation, but not called strong", () => {
    const d = decide(subject, npm({ backlink: borrowing }));
    assert.equal(d.verdict, 'IMPERSONATION');
    assert.equal(d.strength, 'moderate');
  });

  it("a repo root that names some package that doesn't vouch for the repo is a monorepo root, not a red flag", () => {
    assert.equal(decide(subject, npm({ backlink: { status: 'mismatch', claimedName: 'workspace-root', confirmed: false } })).verdict, 'UNKNOWN');
  });
});

describe('monorepo siblings (fake network)', () => {
  const collaborators = (name: string, ...users: string[]) => ({ [`registry.npmjs.org/-/package/${name}/collaborators`]: Object.fromEntries(users.map((u) => [u, 'write'])) });
  const routes = {
    'registry.npmjs.org/undici/latest': manifest('undici', 'nodejs/undici'),
    ...collaborators('undici', 'matteo.collina', 'ronag'),
    'raw.githubusercontent.com/nodejs/undici/HEAD/package.json': { name: 'undici' },
  };

  it('undici-types: same collaborators as undici', async () => {
    const http = new FakeHttp(router({ ...routes, 'registry.npmjs.org/undici-types/latest': manifest('undici-types', 'nodejs/undici'), ...collaborators('undici-types', 'Matteo.Collina') }, { 'undici-types': 5e8, undici: 3e7 }));
    assert.equal((await createTrueOrigin({ http }).verify('undici-types')).verdict, 'LIKELY_OFFICIAL');
  });

  it('a stranger pointing at the same repo', async () => {
    const http = new FakeHttp(router({ ...routes, 'registry.npmjs.org/undici-pro/latest': manifest('undici-pro', 'nodejs/undici'), ...collaborators('undici-pro', 'attacker') }, { 'undici-pro': 30, undici: 3e7 }));
    const v = await createTrueOrigin({ http }).verify('undici-pro');
    assert.equal(v.verdict, 'IMPERSONATION');
    assert.equal(v.strength, 'strong');
    assert.equal(v.canonical, 'pkg:npm/undici');
  });

  it("listing the real maintainers in your own upload doesn't make you one (manifest confusion)", async () => {
    const forged = manifest('undici-pro', 'nodejs/undici', { maintainers: [{ name: 'matteo.collina' }, { name: 'ronag' }] });
    const http = new FakeHttp(router({ ...routes, 'registry.npmjs.org/undici-pro/latest': forged, ...collaborators('undici-pro', 'attacker') }, { 'undici-pro': 30, undici: 3e7 }));
    assert.equal((await createTrueOrigin({ http }).verify('undici-pro')).verdict, 'IMPERSONATION');
  });

  it('a crate in a subfolder of a cargo workspace matches its own Cargo.toml', async () => {
    const http = new FakeHttp(
      router({
        'crates.io/api/v1/crates/regex-syntax': { crate: { name: 'regex-syntax', max_stable_version: '0.8.5', repository: 'https://github.com/rust-lang/regex', recent_downloads: 9e7 } },
        'raw.githubusercontent.com/rust-lang/regex/HEAD/Cargo.toml': '[package]\nname = "regex"\n',
        'raw.githubusercontent.com/rust-lang/regex/HEAD/regex-syntax/Cargo.toml': '[package]\nname = "regex-syntax"\n',
      }),
    );
    assert.equal((await createTrueOrigin({ http }).verify('cargo:regex-syntax')).verdict, 'LIKELY_OFFICIAL');
  });
});

describe('renamed repos', () => {
  const pypi = { 'pypi.org/pypi/dulwich/1.2.21/json': { info: { name: 'dulwich', version: '1.2.21', project_urls: { Source: 'https://github.com/dulwich/dulwich' } } } };
  const signedFromOldName = { 'api.deps.dev/v3/systems/pypi/packages/dulwich/versions/1.2.21': { attestations: [{ sourceRepository: 'https://github.com/jelmer/dulwich', verified: true }] } };
  const pyproject = { 'raw.githubusercontent.com/dulwich/dulwich/HEAD/pyproject.toml': '[project]\nname = "dulwich"\n' };

  it('a signed build under the repo\'s other name is the same repo', async () => {
    const http = new FakeHttp(
      router({ ...pypi, ...signedFromOldName, ...pyproject, 'api.github.com/repos/dulwich/dulwich': { full_name: 'jelmer/dulwich' }, 'api.github.com/repos/jelmer/dulwich': { full_name: 'jelmer/dulwich' } }),
    );
    assert.equal((await createTrueOrigin({ http }).verify('pypi:dulwich==1.2.21')).verdict, 'VERIFIED_OFFICIAL');
  });

  it("if github can't be asked, the disagreement is can't confirm rather than not official", async () => {
    const http = new FakeHttp((u) => (u.hostname === 'api.github.com' ? 403 : router({ ...pypi, ...signedFromOldName, ...pyproject })(u)));
    assert.equal((await createTrueOrigin({ http }).verify('pypi:dulwich==1.2.21')).verdict, 'UNKNOWN');
  });

  it('a build signed from a genuinely different repo is still flagged', async () => {
    const http = new FakeHttp(router({ ...pypi, ...signedFromOldName, ...pyproject, 'api.github.com/repos/dulwich/dulwich': { full_name: 'dulwich/dulwich' }, 'api.github.com/repos/jelmer/dulwich': { full_name: 'jelmer/dulwich' } }));
    assert.equal((await createTrueOrigin({ http }).verify('pypi:dulwich==1.2.21')).verdict, 'SUSPICIOUS');
  });
});
