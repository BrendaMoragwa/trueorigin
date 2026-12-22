import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayPurl, npmPurl } from '../src/core/purl.js';
import { parseRepoUrl } from '../src/core/repo.js';
import { clean } from '../src/core/sanitize.js';
import { InputError, parseSubject } from '../src/core/subject.js';

describe('parseSubject', () => {
  it('parses npm names, scopes and versions', () => {
    assert.deepEqual(parseSubject('axios'), { ecosystem: 'npm', name: 'axios', input: 'axios' });
    assert.deepEqual(parseSubject('@babel/core@7.24.0'), { ecosystem: 'npm', name: '@babel/core', version: '7.24.0', input: '@babel/core@7.24.0' });
    assert.equal(parseSubject('npm:lodash').name, 'lodash');
  });

  it('parses GitHub URLs and shorthands', () => {
    for (const s of ['https://github.com/Axios/Axios', 'github.com/axios/axios.git', 'git@github.com:axios/axios.git', 'github:axios/axios']) {
      assert.deepEqual(parseSubject(s), { ecosystem: 'github', name: 'axios/axios', input: s });
    }
  });

  it('parses purls', () => {
    assert.equal(parseSubject('pkg:npm/%40types/node@20.0.0').name, '@types/node');
    assert.equal(parseSubject('pkg:github/axios/axios').name, 'axios/axios');
  });

  it('parses pypi and cargo subjects', () => {
    assert.deepEqual(parseSubject('pypi:requests==2.32.3'), { ecosystem: 'pypi', name: 'requests', version: '2.32.3', input: 'pypi:requests==2.32.3' });
    assert.equal(parseSubject('pip:Django').ecosystem, 'pypi');
    assert.deepEqual(parseSubject('cargo:serde@1.0.0'), { ecosystem: 'cargo', name: 'serde', version: '1.0.0', input: 'cargo:serde@1.0.0' });
    assert.equal(parseSubject('pkg:pypi/litellm').ecosystem, 'pypi');
  });

  it('rejects junk', () => {
    for (const s of ['', '  ', 'not a package', '../etc/passwd', 'https://github.com/only-owner', 'maven:foo', 'cargo:1bad']) {
      assert.throws(() => parseSubject(s), InputError, s);
    }
  });

  it('treats other urls as websites', () => {
    assert.deepEqual(parseSubject('https://practice-makes-safe.org/'), { ecosystem: 'site', name: 'practice-makes-safe.org', input: 'https://practice-makes-safe.org/' });
  });

  it("says other code hosts aren't supported yet, rather than calling them websites", () => {
    assert.throws(() => parseSubject('https://gitlab.com/x/y'), /gitlab\.com isn't supported yet/);
    assert.throws(() => parseSubject('https://www.bitbucket.org/x/y'), /bitbucket\.org/);
  });
});

describe('parseRepoUrl', () => {
  it('handles npm repository formats', () => {
    const want = { owner: 'expressjs', repo: 'express' };
    for (const s of [
      'git+https://github.com/expressjs/express.git',
      'git://github.com/expressjs/express.git',
      'git+ssh://git@github.com/expressjs/express.git',
      'https://www.github.com/expressjs/express/tree/master',
      'expressjs/express',
      'github:expressjs/express#v5',
    ]) assert.deepEqual(parseRepoUrl(s), want, s);
  });

  it('keeps safe monorepo directories only', () => {
    assert.equal(parseRepoUrl('https://github.com/babel/babel', 'packages/babel-core')?.path, 'packages/babel-core');
    assert.equal(parseRepoUrl('https://github.com/babel/babel', '../../secrets')?.path, undefined);
  });

  it('rejects other hosts', () => {
    assert.equal(parseRepoUrl('https://gitlab.com/a/b'), undefined);
    assert.equal(parseRepoUrl('https://evil.com/github.com/a/b'), undefined);
  });
});

describe('purl', () => {
  it('round-trips for display', () => {
    assert.equal(npmPurl('@babel/core'), 'pkg:npm/%40babel/core');
    assert.equal(displayPurl(npmPurl('@babel/core')), 'npm:@babel/core');
  });
});

describe('clean', () => {
  it('strips control, ANSI and bidi characters and caps length', () => {
    // built from code points so the test file itself doesn't contain bidi chars
    const [esc, rlo, zwsp] = [0x1b, 0x202e, 0x200b].map((n) => String.fromCharCode(n));
    const evil = `ok${esc}[31m${rlo}evil${zwsp}${'x'.repeat(300)}`;
    const out = clean(evil, 20);
    for (const ch of [esc, rlo, zwsp]) assert.ok(!out.includes(ch!));
    assert.equal(out.length, 20);
  });
});
