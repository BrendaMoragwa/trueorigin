import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { depToInput, installSpecs, specToInput } from '../src/integrations/npm-args.js';

describe('npm argument parsing', () => {
  it('drops flags and their values', () => {
    assert.deepEqual(installSpecs(['-D', 'axios', '--tag', 'next', 'react@19', '--save-exact']), ['axios', 'react@19']);
  });

  it('maps specs to verifiable inputs', () => {
    assert.equal(specToInput('axios@^1.2.0'), 'axios@^1.2.0');
    assert.equal(specToInput('alias@npm:lodash@4'), 'lodash@4');
    assert.equal(specToInput('expressjs/express'), 'github:expressjs/express');
    assert.equal(specToInput('git+https://github.com/a/b.git'), 'git+https://github.com/a/b.git');
    assert.equal(specToInput('@scope/pkg'), '@scope/pkg');
    for (const local of ['./lib', '../x', 'file:../x', 'C:\\pkg', 'pkg.tgz', 'workspace:*', 'https://example.com/x.tgz']) {
      assert.equal(specToInput(local), undefined, local);
    }
  });

  it('maps package.json dependencies', () => {
    assert.equal(depToInput('react', '^19.0.0'), 'react');
    assert.equal(depToInput('react', '19.0.0'), 'react@19.0.0');
    assert.equal(depToInput('x', 'npm:lodash@^4'), 'lodash@^4');
    assert.equal(depToInput('x', 'github:a/b'), 'github:a/b');
    assert.equal(depToInput('x', 'file:../x'), undefined);
  });
});
