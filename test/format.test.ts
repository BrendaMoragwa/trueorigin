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
    assert.equal(label({ verdict: 'VERIFIED_OFFICIAL' }), 'OFFICIAL');
    assert.equal(label({ verdict: 'LIKELY_OFFICIAL' }), 'OFFICIAL');
    assert.equal(label({ verdict: 'UNKNOWN' }), "CAN'T CONFIRM");
    assert.equal(label({ verdict: 'SUSPICIOUS' }), 'NOT OFFICIAL');
    assert.equal(label({ verdict: 'IMPERSONATION' }), 'NOT OFFICIAL');
    assert.equal(label({ verdict: 'NOT_FOUND' }), "DOESN'T EXIST");
  });

  it('says why a skill from an unknown publisher was stopped, without calling it a fake', () => {
    assert.equal(label({ verdict: 'UNKNOWN', contents: 'blocked' }), 'BLOCKED');
    assert.equal(label({ verdict: 'UNKNOWN', contents: 'unread' }), 'NOT CHECKED');
    assert.equal(label({ verdict: 'UNKNOWN', contents: 'warnings' }), "CAN'T CONFIRM");
    // a fake stays a fake, whatever else is wrong with it
    assert.equal(label({ verdict: 'IMPERSONATION', contents: 'blocked' }), 'NOT OFFICIAL');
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

  describe('a repo of skills', () => {
    const others = Array.from({ length: 6 }, (_, i) => ({ name: `tool-${i}`, verdict: 'UNKNOWN' as const, contents: 'clear' as const, why: 'nothing flagged' }));
    const repo = verdict({
      verdict: 'IMPERSONATION',
      subject: 'skill:github/someone/skills',
      commit: 'ea59dc0e35a4b7c1d2e3f4a5b6c7d8e9f0a1b2c3',
      evidence: [
        { check: 'source', result: 'info', detail: 'Checked commit ea59dc0e35a4' },
        { check: 'fingerprint', result: 'fail', detail: "mcp-builder: Close to Anthropic's skill" },
        { check: 'lookup', result: 'warn', detail: "couldn't load the list of official skills: offline" },
      ],
      skills: [
        ...others,
        { name: 'agent-eval', verdict: 'UNKNOWN', contents: 'warnings', why: 'warning: the instructions tell the AI to ignore its rules' },
        { name: 'mcp-builder', verdict: 'IMPERSONATION', contents: 'clear', why: "changed copy of Anthropic's skill", canonical: 'https://github.com/anthropics/skills/tree/HEAD/skills/mcp-builder' },
      ],
    });

    it('shows a table, worst first, with runs of the same answer folded', () => {
      const out = formatVerdict(repo);
      assert.match(out, /^ {2}8 skills checked at commit ea59dc0e35a4: 1 not official, 7 can't confirm\.$/m);
      assert.match(out, /^ {2}SKILL {8}ANSWER {9}REASON$/m);
      const rows = out.split('\n').filter((l) => /^ {2}(mcp|agent|6 others)/.test(l));
      assert.deepEqual(rows, [
        "  mcp-builder  NOT OFFICIAL   changed copy of Anthropic's skill",
        "  agent-eval   CAN'T CONFIRM  warning: the instructions tell the AI to ignore its rules",
        "  6 others     CAN'T CONFIRM  nothing flagged",
      ]);
      assert.match(out, /^ {4}mcp-builder {2}https:\/\/github\.com\/anthropics\/skills\/tree\/HEAD\/skills\/mcp-builder$/m);
      assert.ok(/^[\x20-\x7e\n]*$/.test(out), out);
    });

    it('says who publishes a plugin marketplace above the table, since no row does', () => {
      const market = verdict({
        verdict: 'UNKNOWN',
        subject: 'plugin:someone/market@next',
        summary: "Can't confirm this is Example Co's plugin marketplace. Nothing hidden or harmful was found in its 2 skills.",
        skills: [
          { name: 'tasks', verdict: 'VERIFIED_OFFICIAL', contents: 'clear', why: 'official Example Co skill' },
          { name: 'notes', verdict: 'VERIFIED_OFFICIAL', contents: 'clear', why: 'official Example Co skill' },
        ],
      });
      assert.deepEqual(formatVerdict(market).split('\n').slice(0, 4), [
        "CAN'T CONFIRM  plugin:someone/market@next",
        "  Can't confirm this is Example Co's plugin marketplace. Nothing hidden or harmful was found in its 2 skills.",
        '',
        '  2 skills checked: 2 official.',
      ]);
      // a skills repo has no such line: its rows are the whole answer
      assert.equal(formatVerdict({ ...market, subject: 'skill:someone/market' }).split('\n')[1], '  2 skills checked: 2 official.');
    });

    it('counts the skills that were not read apart, in one row', () => {
      const unread = Array.from({ length: 1200 }, (_, i) => ({ name: `big-${i}`, verdict: 'UNKNOWN' as const, contents: 'unread' as const, why: 'the repo is too large to read in full' }));
      const out = formatVerdict({ ...repo, contents: 'unread', skills: [...repo.skills!, ...unread, { name: 'loader', verdict: 'UNKNOWN', contents: 'blocked', why: 'a script is stored in a form that hides what it does' }] });
      assert.match(out, /^ {2}9 of 1,209 skills checked at commit ea59dc0e35a4: 1 not official, 1 blocked, 1,200 not checked, 7 can't confirm\.$/m);
      const rows = out.split('\n').filter((l) => /^ {2}(mcp|loader|1,200 others)/.test(l));
      assert.deepEqual(rows, [
        "  mcp-builder   NOT OFFICIAL   changed copy of Anthropic's skill",
        '  loader        BLOCKED        a script is stored in a form that hides what it does',
        '  1,200 others  NOT CHECKED    the repo is too large to read in full',
      ]);
    });

    it('keeps file-and-line evidence for --details, but always says what went wrong with the check', () => {
      const out = formatVerdict(repo);
      assert.doesNotMatch(out, /Close to Anthropic/);
      assert.match(out, /^ {4}warn {2}couldn't load the list of official skills: offline$/m);
      assert.match(out, /Add --details/);
      const full = formatVerdict(repo, { level: true });
      assert.match(full, /Close to Anthropic/);
      assert.doesNotMatch(full, /Add --details/);
    });

    it('shortens long folder names but keeps them apart', () => {
      const out = formatVerdict({
        ...repo,
        skills: [
          { name: 'plugins/aasb-aas-agent-mcp-builder/skills/agent-evaluation', verdict: 'UNKNOWN', contents: 'clear', why: 'nothing flagged' },
          { name: 'plugins/aasb-aas-ai-product-evaluation-ops/skills/agent-evaluation', verdict: 'UNKNOWN', contents: 'clear', why: 'nothing flagged' },
        ],
      });
      assert.match(out, /^ {2}aasb-aas-agent-m\.\.\.\/agent-evaluation {2}CAN'T CONFIRM/m);
      assert.match(out, /^ {2}aasb-aas-ai-prod\.\.\.\/agent-evaluation {2}CAN'T CONFIRM/m);
    });

    it('wraps a long reason inside its column', () => {
      const out = formatVerdict(repo, { width: 80 }).split('\n');
      const i = out.findIndex((l) => l.startsWith('  agent-eval'));
      assert.equal(out[i], "  agent-eval   CAN'T CONFIRM  warning: the instructions tell the AI to ignore");
      assert.equal(out[i + 1], `${' '.repeat(30)}its rules`);
      // urls stay whole, so only the table has to fit
      assert.ok(out.filter((l) => !l.includes('https:')).every((l) => l.length < 80));
    });

    it('stays one line for an install, where the output has to be short', () => {
      assert.doesNotMatch(formatVerdict(repo, { evidence: false }), /SKILL/);
    });
  });

  describe('a result that comes with a way forward', () => {
    const unread = verdict({
      verdict: 'UNKNOWN',
      contents: 'unread',
      subject: 'skill:some-pack.surge.sh',
      summary: 'This skill was not read, so nothing is known about it. It is on some-pack.surge.sh, and skills can only be read from GitHub and from folders on this machine. If the author also has it on GitHub, install it from there so it can be checked.',
      parts: {
        what: 'This skill was not read, so nothing is known about it',
        why: 'It is on some-pack.surge.sh, and skills can only be read from GitHub and from folders on this machine',
        next: 'If the author also has it on GitHub, install it from there so it can be checked',
      },
      evidence: [{ check: 'source', result: 'fail', detail: 'Nothing was downloaded from some-pack.surge.sh' }],
    });

    it('shows what happened, why and what to do as one row each, wrapped in their column', () => {
      assert.deepEqual(formatVerdict(unread, { width: 80 }).split('\n'), [
        'NOT CHECKED  skill:some-pack.surge.sh',
        '',
        '  RESULT     This skill was not read, so nothing is known about it',
        '  REASON     It is on some-pack.surge.sh, and skills can only be read from',
        '             GitHub and from folders on this machine',
        '  NEXT STEP  If the author also has it on GitHub, install it from there so it',
        '             can be checked',
      ]);
    });

    it('keeps the evidence for --details, and one short block for an install', () => {
      assert.doesNotMatch(formatVerdict(unread), /Nothing was downloaded/);
      assert.match(formatVerdict(unread, { level: true }), /^ {4}fail {2}Nothing was downloaded from some-pack\.surge\.sh$/m);
      assert.doesNotMatch(formatVerdict(unread, { evidence: false }), /RESULT/);
    });
  });

  it('wraps a long summary at a space, not wherever the terminal ends', () => {
    const long = verdict({ summary: 'Close to the official skill, but not a version they published. Fine if it came from their own app or you edited it; if not, use the official one.', evidence: [] });
    const out = formatVerdict(long, { width: 60 }).split('\n');
    assert.equal(out[1], '  Close to the official skill, but not a version they');
    assert.ok(out.slice(1).every((l) => l.startsWith('  ') && l.length < 60));
    assert.equal(formatVerdict(long).split('\n').length, 2);
  });

  it('wraps long evidence under its own text', () => {
    const long = verdict({ evidence: [{ check: 'source', result: 'pass', detail: "Downloaded from anthropics/skills, Anthropic's official skills repo (proof on Anthropic's own website)" }] });
    const out = formatVerdict(long, { width: 80 }).split('\n');
    assert.equal(out[2], "    ok    Downloaded from anthropics/skills, Anthropic's official skills repo");
    assert.equal(out[3], "          (proof on Anthropic's own website)");
    // no width (a pipe, a file): one line each, so grep still works
    assert.equal(formatVerdict(long).split('\n').length, 3);
  });

  it('is plain ascii, no symbol icons', () => {
    const out = formatVerdict(verdict({ verdict: 'IMPERSONATION', canonical: 'pkg:npm/axios' }), { level: true });
    assert.ok(/^[\x20-\x7e\n]*$/.test(out), out);
  });
});
