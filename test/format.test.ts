import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatVerdict, label } from '../src/cli/format.js';
import type { Verdict } from '../src/core/types.js';

// tests don't run in a TTY, so output has no colour codes and can be compared directly
const verdict = (v: Partial<Verdict>): Verdict => ({
  schemaVersion: '1',
  input: 'axios',
  subject: 'pkg:npm/axios',
  verdict: 'VERIFIED_OFFICIAL',
  strength: 'strong',
  summary: 'Signed build and source repo confirm this is the official "axios".',
  evidence: [
    { check: 'registry', result: 'pass', detail: 'Published on npm' },
    { check: 'popularity', result: 'info', detail: '155.8M downloads in the last week' },
  ],
  checkedAt: '2026-12-20T00:00:00.000Z',
  ...v,
});

describe('output', () => {
  it('maps the six levels onto four plain answers', () => {
    assert.equal(label('VERIFIED_OFFICIAL'), 'OFFICIAL');
    assert.equal(label('LIKELY_OFFICIAL'), 'OFFICIAL');
    assert.equal(label('UNKNOWN'), "CAN'T CONFIRM");
    assert.equal(label('SUSPICIOUS'), 'NOT OFFICIAL');
    assert.equal(label('IMPERSONATION'), 'NOT OFFICIAL');
    assert.equal(label('NOT_FOUND'), "DOESN'T EXIST");
  });

  it('shows evidence by default, hides it when asked', () => {
    const full = formatVerdict(verdict({}));
    assert.match(full, /^OFFICIAL {2}npm:axios$/m);
    assert.match(full, /^ {4}ok {4}Published on npm$/m);
    assert.match(full, /^ {4}info {2}155\.8M downloads/m);
    assert.doesNotMatch(formatVerdict(verdict({}), { evidence: false }), /Published on npm/);
  });

  it('shows the detailed level only with details', () => {
    assert.doesNotMatch(formatVerdict(verdict({})), /verified official, strong/);
    assert.match(formatVerdict(verdict({}), { level: true }), /\(verified official, strong\)/);
  });

  it('shows the official source when there is one', () => {
    const out = formatVerdict(verdict({ verdict: 'SUSPICIOUS', subject: 'pkg:npm/axois', canonical: 'pkg:npm/axios' }));
    assert.match(out, /^NOT OFFICIAL {2}npm:axois$/m);
    assert.match(out, /^ {2}Official source: npm:axios$/m);
  });

  it('is plain ascii, no symbol icons', () => {
    const out = formatVerdict(verdict({ verdict: 'IMPERSONATION', canonical: 'pkg:npm/axios' }), { level: true });
    assert.ok(/^[\x20-\x7e\n]*$/.test(out), out);
  });
});
