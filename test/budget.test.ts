// the index has a size limit, and community repos are the ones that give way
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { INDEX_BUDGET, INDEX_MAX_BYTES, withinBudget, type Weighed } from '../src/skills/budget.js';
import type { SourceList } from '../src/skills/sources.js';

const company = (bytes: number): Weighed => ({ kind: 'company', bytes, stars: 0 });
const directory = (bytes: number): Weighed => ({ kind: 'directory', bytes, stars: 0 });
const community = (bytes: number, stars: number): Weighed => ({ kind: 'community', bytes, stars });

describe('index budget', () => {
  it('publishes less than a checker downloads', () => {
    assert.ok(INDEX_BUDGET < INDEX_MAX_BYTES);
    const { community: rule } = JSON.parse(readFileSync('data/skills/verified-sources.json', 'utf8')) as SourceList;
    assert.ok(rule!.max_mib * 1024 * 1024 < INDEX_BUDGET);
  });

  it('keeps everything that fits', () => {
    assert.deepEqual(withinBudget([company(40), directory(30), community(20, 5)], 100), [true, true, true]);
    assert.deepEqual(withinBudget([], 0), []);
  });

  it('lets the least starred community repos go first', () => {
    const repos = [company(50), community(30, 100), community(30, 900), community(30, 500)];
    assert.deepEqual(withinBudget(repos, 115), [true, false, true, true]);
    assert.deepEqual(withinBudget(repos, 85), [true, false, true, false]);
  });

  it('passes over a repo too big for the room left, and still takes a smaller one', () => {
    assert.deepEqual(withinBudget([company(50), community(60, 900), community(10, 100)], 100), [true, false, true]);
  });

  it('between repos with the same stars, keeps the earlier one', () => {
    assert.deepEqual(withinBudget([community(10, 7), community(10, 7)], 10), [true, false]);
  });

  it('holds community repos to their share even when there is room', () => {
    assert.deepEqual(withinBudget([company(10), community(30, 900), community(30, 500)], 1000, 40), [true, true, false]);
    // and to less than their share when the others leave less
    assert.deepEqual(withinBudget([company(90), community(30, 900), community(5, 500)], 100, 40), [true, false, true]);
  });

  it('never drops a company or directory repo: over the budget is a failed build', () => {
    assert.equal(withinBudget([company(60), directory(50), community(1, 9)], 100), undefined);
    assert.deepEqual(withinBudget([company(60), directory(40), community(1, 9)], 100), [true, true, false]);
  });
});
