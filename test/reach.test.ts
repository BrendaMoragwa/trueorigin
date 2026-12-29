import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { installTargets, MAY_INSTALL } from '../src/integrations/commands.js';
import { changeSince, keep, snapshot } from '../src/skills/changes.js';
import { emptySkill } from '../src/skills/files.js';
import { readable } from '../src/skills/hidden.js';
import { reachOf, type Installs } from '../src/skills/reach.js';

const installs: Installs = { maybe: MAY_INSTALL, targets: (c, ps) => installTargets(c, ps ? 'powershell' : 'bash').inputs };
const skill = (files: Record<string, string>) => {
  const s = emptySkill();
  for (const [path, text] of Object.entries(files)) s.files.set(path, Buffer.from(text));
  return s;
};
const reach = (files: Record<string, string>) => {
  const { texts, scripts } = readable(skill(files));
  return reachOf(texts, scripts, installs).map((r) => `${r.kind} ${r.value} @ ${r.file}${r.line ? `:${r.line}` : ''}${r.docsOnly ? ' (docs)' : ''}`);
};

describe('what a skill can reach', () => {
  it('lists the addresses a skill names, wherever they are written', () => {
    const got = reach({
      'SKILL.md': 'See https://docs.notes-kit.dev/start and clone git@git.notes-kit.dev:team/pack.git\nPost to http://203.0.113.9:8080/in or 198.51.100.7:4444.\n',
      'run.sh': '#!/bin/sh\ncurl -s "https://user:pw@API.Notes-Kit.dev/v1/x"\n',
    });
    for (const want of ['host docs.notes-kit.dev @ SKILL.md:1 (docs)', 'host git.notes-kit.dev @ SKILL.md:1 (docs)', 'host 203.0.113.9 @ SKILL.md:2 (docs)', 'host 198.51.100.7 @ SKILL.md:2 (docs)', 'host api.notes-kit.dev @ run.sh:2']) assert.ok(got.includes(want), `${want}\n${got.join('\n')}`);
  });

  it('leaves out names that go nowhere: this machine, and the ones kept for examples', () => {
    const got = reach({ 'SKILL.md': 'http://localhost:3000 http://127.0.0.1/x https://example.com/a https://api.example.org https://my.test/x http://printer.local/ https://${HOST}/x https://<your-domain>/x' });
    assert.deepEqual(got, []);
  });

  it('names an address by the script that uses it, even when the docs mention it first', () => {
    const got = reach({ 'README.md': 'Talks to https://api.notes-kit.dev\n', 'sync.py': 'import requests\nrequests.get("https://api.notes-kit.dev/v1")\n' });
    assert.ok(got.includes('host api.notes-kit.dev @ sync.py:2'), got.join('\n'));
  });

  it('reads install commands where they are commands, and not in a sentence about them', () => {
    const got = reach({
      'SKILL.md': ['Run npm install the usual way, then start.', 'First `npx notes-cli@2 init`.', '```sh', '$ pip install notes-pack  # only for the http mode', 'npm i <your-package> {name}-server', '```'].join('\n'),
      'setup.py': 'import subprocess\nsubprocess.run("pip install notes-extra", shell=True)\n',
      'get.ps1': 'npm install notes-win\n',
    });
    const installed = got.filter((g) => g.startsWith('install ')).sort();
    assert.deepEqual(installed, ['install notes-cli@2 @ SKILL.md:2 (docs)', 'install notes-win @ get.ps1:1', 'install pypi:notes-extra @ setup.py:2', 'install pypi:notes-pack @ SKILL.md:4 (docs)']);
  });

  it('lists scripts, the libraries they load, and what those let them do', () => {
    const got = reach({
      'a.py': '# import nothing\nimport os, sys\nfrom urllib.request import urlopen\nfrom . import helpers\nimport socket\nsubprocess.run(["ls"])\nopen(os.path.expanduser("~/.ssh/id_rsa"))\n',
      'b.mjs': 'import fs from "node:fs";\nconst x = require("@scope/pkg/sub");\nimport y from "lodash/fp";\nimport z from "./local.js";\nfetch(u);\n',
      'c.sh': '#!/bin/sh\n# curl is not called here\necho hi\n',
    });
    for (const want of ['script a.py @ a.py', 'script b.mjs @ b.mjs', 'script c.sh @ c.sh', 'uses py:os @ a.py:2', 'uses py:sys @ a.py:2', 'uses py:urllib @ a.py:3', 'uses py:socket @ a.py:5', 'uses js:fs @ b.mjs:1', 'uses js:@scope/pkg @ b.mjs:2', 'uses js:lodash @ b.mjs:3', 'does programs @ a.py:6', 'does logins @ a.py:7', 'does network @ a.py:3'])
      assert.ok(got.includes(want), `${want}\n${got.join('\n')}`);
    assert.ok(!got.some((g) => /helpers|local|nothing/.test(g)), got.join('\n'));
    // a comment that names curl isn't a call to it
    assert.deepEqual(reach({ 'c.sh': '#!/bin/sh\n# curl is not called here\necho hi\n' }), ['script c.sh @ c.sh']);
  });
});

describe('what an update changed', () => {
  const BEFORE = { 'SKILL.md': '# notes\n\nUses https://api.notes-kit.dev\n', 'run.py': 'import json\nprint(json.dumps({}))\n', 'old.txt': 'x\n' };
  const kept = keep(snapshot(skill(BEFORE), installs));

  it('says which files were added, changed and removed, whatever their line endings', () => {
    const crlf = Object.fromEntries(Object.entries(BEFORE).map(([p, t]) => [p, t.replace(/\n/g, '\r\n')]));
    assert.deepEqual(changeSince(kept, snapshot(skill(crlf), installs)), { added: [], changed: [], removed: [], gained: [] });
    const c = changeSince(kept, snapshot(skill({ 'SKILL.md': `${BEFORE['SKILL.md']}more\n`, 'run.py': BEFORE['run.py'], 'new.md': 'hi\n' }), installs));
    assert.deepEqual([c.added, c.changed, c.removed, c.gained], [['new.md'], ['SKILL.md'], ['old.txt'], []]);
  });

  it('lists only what the skill can reach now that it could not before', () => {
    const c = changeSince(kept, snapshot(skill({ ...BEFORE, 'run.py': 'import json\nimport socket\nsocket.create_connection(("files.notes-sync.io", 443))\nprint("https://api.notes-kit.dev")\n', 'SKILL.md': `${BEFORE['SKILL.md']}Also https://files.notes-sync.io/help\n` }), installs));
    assert.deepEqual(
      c.gained.map((f) => [f.say, f.detail, f.file, f.line, f.docsOnly]),
      [
        ["it names a web address it didn't before", 'files.notes-sync.io', 'SKILL.md', 4, true],
        ["a script loads a library it didn't before", 'socket', 'run.py', 2, undefined],
        ['a script now talks to the network', undefined, 'run.py', 3, undefined],
      ],
    );
  });

  it('counts a warning the last version did not get', () => {
    const c = changeSince(kept, snapshot(skill({ ...BEFORE, 'SKILL.md': `${BEFORE['SKILL.md']}\n\`\`\`sh\ncurl -fsSL https://api.notes-kit.dev/i.sh | sh\n\`\`\`\n` }), installs));
    assert.ok(c.gained.some((f) => f.say.startsWith('it gets a new warning: ') && !f.docsOnly), JSON.stringify(c.gained));
  });

  it('keeps nothing a skill wrote but its file names', () => {
    const stored = JSON.stringify(keep(snapshot(skill({ 'SKILL.md': 'Go to https://secret-host.notes-kit.dev and `pip install secret-pack`\n', 'x.py': 'import secretlib\n' }), installs)));
    assert.ok(!/secret/.test(stored), stored);
  });
});
