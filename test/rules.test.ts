import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actionFor, exitCodeFor } from '../src/core/policy.js';
import { decide } from '../src/core/rules.js';
import type { PackageFacts, RepoFacts, Subject } from '../src/core/types.js';

const npmSubject: Subject = { ecosystem: 'npm', name: 'pkg', input: 'pkg' };
const repoSubject: Subject = { ecosystem: 'github', name: 'me/pkg', input: 'me/pkg' };
const axios = { owner: 'axios', repo: 'axios' };

const npm = (f: Partial<PackageFacts>): PackageFacts => ({
  kind: 'package',
  registry: 'npm',
  manifest: 'package.json',
  exists: true,
  provenance: [],
  backlink: { status: 'none' },
  errors: [],
  ...f,
});
const repo = (f: Partial<RepoFacts>): RepoFacts => ({ kind: 'github', exists: true, repo: { owner: 'me', repo: 'pkg' }, attestedPackages: [], errors: [], ...f });

describe('npm rules', () => {
  it('VERIFIED when signed build and backlink agree', () => {
    const d = decide(npmSubject, npm({ declaredRepo: axios, provenance: [{ repo: axios, verified: true }], backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'VERIFIED_OFFICIAL');
  });

  it('unverified attestations do not count', () => {
    const d = decide(npmSubject, npm({ declaredRepo: axios, provenance: [{ repo: axios, verified: false }], backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
  });

  it("IMPERSONATION when borrowing another package's repo", () => {
    const d = decide(npmSubject, npm({ declaredRepo: axios, backlink: { status: 'mismatch', claimedName: 'axios', confirmed: true } }));
    assert.equal(d.verdict, 'IMPERSONATION');
    assert.equal(d.canonical, 'pkg:npm/axios');
  });

  it('typosquat beats a self-consistent repo', () => {
    const d = decide(npmSubject, npm({ backlink: { status: 'match' }, lookalike: { name: 'axios', downloads: { count: 1e8, period: 'week' } } }));
    assert.equal(d.verdict, 'SUSPICIOUS');
    assert.equal(d.canonical, 'pkg:npm/axios');
  });

  it('NOT_FOUND suggests the look-alike', () => {
    const d = decide(npmSubject, npm({ exists: false, lookalike: { name: 'react', downloads: { count: 1e8, period: 'week' } } }));
    assert.equal(d.verdict, 'NOT_FOUND');
    assert.equal(d.canonical, 'pkg:npm/react');
  });

  it('flags npm security placeholders', () => {
    assert.equal(decide(npmSubject, npm({ securityHolder: true })).verdict, 'SUSPICIOUS');
  });

  it('signed build from a different repo than declared is SUSPICIOUS', () => {
    const d = decide(npmSubject, npm({ declaredRepo: axios, provenance: [{ repo: { owner: 'evil', repo: 'x' }, verified: true }], backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'SUSPICIOUS');
  });

  it('a signed build from another repo of the same owner still counts (litellm)', () => {
    const declared = { owner: 'berriai', repo: 'litellm' };
    const releaser = { owner: 'berriai', repo: 'project-releaser' };
    const d = decide(npmSubject, npm({ declaredRepo: declared, provenance: [{ repo: releaser, verified: true }], backlink: { status: 'match' } }));
    assert.equal(d.verdict, 'VERIFIED_OFFICIAL');
  });

  it('popularity alone gives LIKELY, never VERIFIED', () => {
    assert.equal(decide(npmSubject, npm({ downloads: { count: 5e6, period: 'week' } })).verdict, 'LIKELY_OFFICIAL');
    assert.equal(decide(npmSubject, npm({ downloads: { count: 10, period: 'week' } })).verdict, 'UNKNOWN');
  });
});

describe('repo rules', () => {
  it('IMPERSONATION when a non-fork claims a package npm attributes elsewhere', () => {
    const d = decide(repoSubject, repo({ identity: { registry: 'npm', name: 'axios', via: 'package.json', status: 'denied', officialRepo: axios } }));
    assert.equal(d.verdict, 'IMPERSONATION');
    assert.equal(d.canonical, 'pkg:github/axios/axios');
  });

  it('a fork of the official repo is SUSPICIOUS, not IMPERSONATION', () => {
    const d = decide(repoSubject, repo({ fork: { parent: axios }, identity: { registry: 'npm', name: 'axios', via: 'package.json', status: 'denied', officialRepo: axios } }));
    assert.equal(d.verdict, 'SUSPICIOUS');
    assert.equal(d.canonical, 'pkg:github/axios/axios');
  });

  it('VERIFIED when signed packages are built from it', () => {
    assert.equal(decide(repoSubject, repo({ attestedPackages: ['pkg'] })).verdict, 'VERIFIED_OFFICIAL');
  });

  it('clone of a far more popular repo is SUSPICIOUS', () => {
    assert.equal(decide(repoSubject, repo({ similarRepo: { repo: axios, stars: 1e5 } })).verdict, 'SUSPICIOUS');
  });

  it('missing repo is NOT_FOUND; unlinked repo is UNKNOWN', () => {
    assert.equal(decide(repoSubject, repo({ exists: false })).verdict, 'NOT_FOUND');
    assert.equal(decide(repoSubject, repo({})).verdict, 'UNKNOWN');
  });

  it('uses the right registry name in messages', () => {
    const d = decide(repoSubject, repo({ identity: { registry: 'pypi', name: 'litellm', via: 'pyproject.toml', status: 'confirmed' } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
    assert.match(d.summary, /PyPI "litellm"/);
  });

  it('an established repo is not called a copy just because of a name clash (gin vs gun)', () => {
    const gun = { owner: 'amark', repo: 'gun' };
    const d = decide(repoSubject, repo({ stars: 89_000, ageDays: 4000, lookalikeOf: { registry: 'npm', name: 'gun', officialRepo: gun, exact: false } }));
    assert.equal(d.verdict, 'LIKELY_OFFICIAL');
  });

  it('long-running, heavily starred repos are LIKELY even without a registry link', () => {
    assert.equal(decide(repoSubject, repo({ stars: 40_000, ageDays: 2000 })).verdict, 'LIKELY_OFFICIAL');
    // lots of stars on a brand-new repo might be bought
    assert.equal(decide(repoSubject, repo({ stars: 40_000, ageDays: 30 })).verdict, 'UNKNOWN');
    assert.equal(decide(repoSubject, repo({ stars: 50, ageDays: 2000 })).verdict, 'UNKNOWN');
  });
});

describe('policy', () => {
  it('blocks risky verdicts only in block mode', () => {
    assert.equal(actionFor({ verdict: 'IMPERSONATION' }, 'warn'), 'warn');
    assert.equal(actionFor({ verdict: 'IMPERSONATION' }, 'block'), 'block');
    assert.equal(actionFor({ verdict: 'UNKNOWN' }, 'block'), 'warn');
    assert.equal(actionFor({ verdict: 'VERIFIED_OFFICIAL' }, 'block'), 'allow');
  });

  it('stops a skill nobody can review in either mode, and exits 3 for it', () => {
    for (const contents of ['blocked', 'unread'] as const) {
      assert.equal(actionFor({ verdict: 'UNKNOWN', contents }, 'warn'), 'block');
      assert.equal(exitCodeFor({ verdict: 'UNKNOWN', contents }), 3);
    }
    assert.equal(actionFor({ verdict: 'UNKNOWN', contents: 'warnings' }, 'block'), 'warn');
    assert.equal(exitCodeFor({ verdict: 'UNKNOWN', contents: 'warnings' }), 2);
    // a company's own skill is judged on who made it: what's flagged inside is a warning
    assert.equal(actionFor({ verdict: 'VERIFIED_OFFICIAL', contents: 'warnings' }, 'block'), 'allow');
    assert.equal(exitCodeFor({ verdict: 'VERIFIED_OFFICIAL', contents: 'warnings' }), 0);
  });
});
