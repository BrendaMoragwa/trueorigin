import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FileCache, MemoryCache } from '../src/adapters/cache.js';

const dirs: string[] = [];
const freshDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'trueorigin-cache-'));
  dirs.push(d);
  return d;
};
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe('FileCache', () => {
  it('round-trips and respects ttl', async () => {
    const cache = new FileCache(await freshDir());
    await cache.set('k', { status: 200, body: 'hi' }, 60_000);
    assert.deepEqual(await cache.get('k'), { status: 200, body: 'hi' });
    await cache.set('gone', { status: 200, body: 'x' }, -1);
    assert.equal(await cache.get('gone'), undefined);
    assert.equal(await cache.get('never-set'), undefined);
  });

  it('prunes entries and temp files older than a day, keeps fresh ones', async () => {
    const dir = await freshDir();
    // written by hand: cache.set() would start its own background prune and race this one
    await writeFile(join(dir, 'fresh.json'), '{}');
    const cache = new FileCache(dir);
    const old = join(dir, 'old.json');
    const tmp = join(dir, 'left.123.tmp');
    for (const f of [old, tmp]) {
      await writeFile(f, '{}');
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
      await utimes(f, twoDaysAgo, twoDaysAgo);
    }
    await writeFile(join(dir, 'unrelated.txt'), 'leave me');

    assert.equal(await cache.prune(), 2);
    const left = await readdir(dir);
    assert.equal(left.length, 2); // fresh entry + unrelated file
    assert.ok(left.includes('unrelated.txt'));
  });

  it('never throws on a broken cache dir', async () => {
    // a regular file where the cache dir should be: mkdir/readdir under it fail
    const blocker = join(await freshDir(), 'not-a-dir');
    await writeFile(blocker, '');
    const cache = new FileCache(join(blocker, 'cache'));
    await cache.set('k', { status: 200, body: 'x' }, 1000);
    assert.equal(await cache.get('k'), undefined);
    assert.equal(await cache.prune(), 0);
  });
});

describe('MemoryCache', () => {
  it('round-trips and expires', async () => {
    const cache = new MemoryCache();
    await cache.set('k', { status: 404, body: '' }, 60_000);
    assert.equal((await cache.get('k'))?.status, 404);
    await cache.set('k', { status: 200, body: '' }, -1);
    assert.equal(await cache.get('k'), undefined);
  });
});
