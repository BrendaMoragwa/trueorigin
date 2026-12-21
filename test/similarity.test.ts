import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { editDistance, typoCandidates } from '../src/core/similarity.js';

describe('editDistance', () => {
  it('counts transpositions as one edit', () => {
    assert.equal(editDistance('axois', 'axios'), 1);
    assert.equal(editDistance('react', 'raect'), 1);
    assert.equal(editDistance('lodash', 'lodash'), 0);
  });

  it('short-circuits past the bound', () => {
    assert.equal(editDistance('a', 'abcdef', 2), 3);
    assert.equal(editDistance('express', 'koa', 2), 3);
  });
});

describe('typoCandidates', () => {
  it('recovers the intended name for common typo classes', () => {
    const cases: [string, string][] = [
      ['axois', 'axios'], // transposition
      ['expres', 'express'], // dropped double letter
      ['lodsh', 'lodash'], // missing vowel
      ['reactt', 'react'], // duplicate
      ['l0dash', 'lodash'], // homoglyph
      ['react_dom', 'react-dom'], // separator
      ['axios-js', 'axios'], // affix
      ['crossenv', 'cross-env'], // missing hyphen
    ];
    for (const [typo, intended] of cases) assert.ok(typoCandidates(typo).includes(intended), `${typo} -> ${intended}`);
  });

  it('strips decoy words attackers add to look legit', () => {
    for (const fake of ['axios-official', 'real-axios', 'axioshq', 'axios-v2', 'official-axios-secure', 'axios.js']) {
      assert.ok(typoCandidates(fake).includes('axios'), fake);
    }
  });

  it('skips one-letter edits on short names', () => {
    assert.ok(!typoCandidates('gin').includes('gun'));
    assert.ok(!typoCandidates('vue').includes('vie'));
  });

  it("doesn't chop up ordinary names", () => {
    assert.ok(!typoCandidates('theme').includes('me'));
    assert.ok(!typoCandidates('base64').includes('base'));
    assert.ok(!typoCandidates('realtime').includes('time'));
  });

  it('keeps decoy candidates even with a small limit', () => {
    assert.ok(typoCandidates('express-official-latest', 5).includes('express'));
  });

  it('never includes the input and respects the limit', () => {
    const c = typoCandidates('typescript', 50);
    assert.ok(!c.includes('typescript'));
    assert.ok(c.length <= 50);
  });
});
