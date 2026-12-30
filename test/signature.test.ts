// the published skill index has to carry trueorigin's signature: a changed copy is refused
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, it } from 'node:test';
import { SKILL_INDEX_URL, SkillIndex } from '../src/adapters/skill.js';
import type { HttpClient } from '../src/core/types.js';
import { INDEX_MAX_BYTES } from '../src/skills/budget.js';
import { INDEX_SCHEMA } from '../src/skills/official.js';
import { INDEX_KEYS, openSigned } from '../src/skills/signature.js';

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, pinned: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
};
const seal = (json: string, key: KeyObject) => `${sign(null, Buffer.from(json), key).toString('base64')}\n${json}`;

const ours = pair();
const INDEX = JSON.stringify({ schema: 3, built: '2026-12-28T00:00:00.000Z', sources: [], skills: [], sites: [], bad: [] });

describe('signed skill index', () => {
  it('opens what the key signed', () => {
    assert.equal(openSigned(seal(INDEX, ours.privateKey), [ours.pinned]), INDEX);
    // json with line breaks of its own: only the first line is the signature
    const spaced = '{\n  "schema": 2\n}\n';
    assert.equal(openSigned(seal(spaced, ours.privateKey), [ours.pinned]), spaced);
  });

  it('refuses a file that was changed after signing', () => {
    const signed = seal(INDEX, ours.privateKey);
    assert.throws(() => openSigned(signed.replace('"sources":[]', '"sources":[{}]'), [ours.pinned]), /not signed by trueorigin/);
    assert.throws(() => openSigned(`${signed} `, [ours.pinned]), /not signed by trueorigin/);
  });

  it('refuses a file signed by someone else, or by no one', () => {
    assert.throws(() => openSigned(seal(INDEX, pair().privateKey), [ours.pinned]), /not signed by trueorigin/);
    assert.throws(() => openSigned(INDEX, [ours.pinned]), /not signed by trueorigin/);
    assert.throws(() => openSigned(`\n${INDEX}`, [ours.pinned]), /not signed by trueorigin/);
    assert.throws(() => openSigned(`AAAA\n${INDEX}`, [ours.pinned]), /not signed by trueorigin/);
    assert.throws(() => openSigned('', [ours.pinned]), /not signed by trueorigin/);
    // no pinned key means nothing can be trusted, not everything
    assert.throws(() => openSigned(seal(INDEX, ours.privateKey), []), /not signed by trueorigin/);
  });

  it('accepts either key while one is being replaced', () => {
    const next = pair();
    assert.equal(openSigned(seal(INDEX, next.privateKey), [ours.pinned, next.pinned]), INDEX);
    assert.equal(openSigned(seal(INDEX, ours.privateKey), [ours.pinned, next.pinned]), INDEX);
  });

  it('pins keys that are real ed25519 keys', () => {
    for (const key of INDEX_KEYS) assert.equal(createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
  });
});

describe('loading the index', () => {
  const serving = (body: string) => ({ get: async () => ({ status: 200, body }) }) as unknown as HttpClient;
  const elsewhere = 'https://raw.githubusercontent.com/someone/fork/skill-index/skills-index.json';

  it('asks for the file named after the format it reads', () => {
    // the nightly build publishes under the same name (docs/adr/0006)
    assert.ok(SKILL_INDEX_URL.endsWith(`/skill-index/skills-index.v${INDEX_SCHEMA}.signed`), SKILL_INDEX_URL);
  });

  it('takes the published index only with the signature', async () => {
    const good = await new SkillIndex(serving(seal(INDEX, ours.privateKey)), SKILL_INDEX_URL, [ours.pinned]).load();
    assert.equal(good.built, '2026-12-28T00:00:00.000Z');
    await assert.rejects(new SkillIndex(serving(INDEX), SKILL_INDEX_URL, [ours.pinned]).load(), /not signed by trueorigin/);
    await assert.rejects(new SkillIndex(serving(seal(INDEX, pair().privateKey)), SKILL_INDEX_URL, [ours.pinned]).load(), /not signed by trueorigin/);
  });

  it('asks for the index with its own size limit, not the one for api answers', async () => {
    const limits: unknown[] = [];
    const http = { get: async (_url: string, maxBytes?: number) => (limits.push(maxBytes), { status: 200, body: seal(INDEX, ours.privateKey) }) } as unknown as HttpClient;
    await new SkillIndex(http, SKILL_INDEX_URL, [ours.pinned]).load();
    assert.deepEqual(limits, [INDEX_MAX_BYTES]);
  });

  it('takes an index you point it at as it is, unless it claims a signature', async () => {
    assert.equal((await new SkillIndex(serving(INDEX), elsewhere, [ours.pinned]).load()).built, '2026-12-28T00:00:00.000Z');
    // a copy of the published file still has to check out
    assert.equal((await new SkillIndex(serving(seal(INDEX, ours.privateKey)), elsewhere, [ours.pinned]).load()).built, '2026-12-28T00:00:00.000Z');
    await assert.rejects(new SkillIndex(serving(seal(INDEX, pair().privateKey)), elsewhere, [ours.pinned]).load(), /not signed by trueorigin/);
  });
});
