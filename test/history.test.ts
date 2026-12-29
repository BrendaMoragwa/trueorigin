// a repo's history read in one pass for the index build: the log, which commits touched which skill
// folder, and git's tree objects
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { blobsUnder, commitsTouching, isFolder, parseLog, parseTrees, skillFolders, treeAt, type Commit, type TreeEntry } from '../src/skills/history.js';

const id = (n: number) => n.toString(16).padStart(40, '0');
const commit = (n: number, ...paths: string[]): Commit => ({ id: id(n), date: '2026-12-01', paths });
// what `git log -z --format=%x00%x00%H %cs --name-only` prints for a commit
const logged = (c: Commit) => `\0\0${c.id} ${c.date}\0${c.paths.length ? `\n${c.paths.map((p) => `${p}\0`).join('')}` : ''}`;

describe('reading git log', () => {
  it('reads each commit with the paths it changed', () => {
    const history = [commit(3, 'skills/pdf/SKILL.md', 'skills/pdf/scripts/fill.py'), commit(2), commit(1, 'README.md')];
    assert.deepEqual(parseLog(history.map(logged).join('')), history);
    assert.deepEqual(parseLog(''), []);
  });

  it('keeps a path as it is, spaces, newlines and other alphabets included', () => {
    const history = [commit(2, 'my skills/\u6587\u6863/SKILL.md', '\nstarts with a newline', 'a\nb')];
    assert.deepEqual(parseLog(logged(history[0]!)), history);
  });

  it('cannot be told about a commit by a file name', () => {
    // a file named like a commit line is still a file: only two NULs open a commit, and a path can't hold one
    const fake = `${id(9)} 2020-01-01`;
    const history = [commit(2, 'a.txt', fake, `\n${fake}`), commit(1, fake)];
    const read = parseLog(history.map(logged).join(''));
    assert.deepEqual(read.map((c) => c.id), [id(2), id(1)]);
    assert.deepEqual(read, history);
  });

  it('refuses output that is not this log', () => {
    assert.throws(() => parseLog('commit abc\nAuthor: someone\n'), /expected a commit/);
    assert.throws(() => parseLog(`\0\0${id(1)} yesterday\0`), /expected a commit/);
  });
});

describe('skill folders in a history', () => {
  it('finds every folder that ever had a SKILL.md, whatever its case, the repo itself included', () => {
    const history = [commit(3, 'SKILL.md', 'b/skill.md', 'a/Skill.MD'), commit(2, 'a/deep/er/SKILL.md', 'a/notes.md'), commit(1, 'docs/SKILL.md.bak', 'docs/MYSKILL.md')];
    assert.deepEqual(skillFolders(history), ['', 'a', 'a/deep/er', 'b']);
  });

  it('leaves out dependencies, git folders and names that would not fit on a line', () => {
    const history = [commit(1, 'node_modules/x/SKILL.md', 'pkg/node_modules/y/SKILL.md', '.git/SKILL.md', 'two\nlines/SKILL.md', 'tab\there/SKILL.md', 'fine/SKILL.md')];
    assert.deepEqual(skillFolders(history), ['fine']);
  });
});

describe('which commits touched a folder', () => {
  const history = [
    commit(5, 'skills/pdf/scripts/fill.py'),
    commit(4, 'README.md'),
    commit(3, 'skills/pdf/SKILL.md', 'skills/pdf/LICENSE.txt', 'skills/docx/SKILL.md'),
    commit(2),
    commit(1, 'skills/pdf/SKILL.md', 'skills/pdf-tools/x.md'),
  ];

  it('gives each folder its commits, newest first, once per commit', () => {
    const touched = commitsTouching(history, ['skills/docx', 'skills/pdf'], 400);
    assert.deepEqual(touched.get('skills/pdf'), [0, 2, 4]);
    assert.deepEqual(touched.get('skills/docx'), [2]);
  });

  it('counts a change for every skill folder above it, and for the repo when the repo is a skill', () => {
    const touched = commitsTouching(history, ['', 'skills', 'skills/pdf', 'skills/pdf/scripts'], 400);
    assert.deepEqual(touched.get(''), [0, 1, 2, 4]);
    assert.deepEqual(touched.get('skills'), [0, 2, 4]);
    assert.deepEqual(touched.get('skills/pdf/scripts'), [0]);
  });

  it('does not mix up folders that start the same', () => {
    assert.deepEqual(commitsTouching(history, ['skills/pdf-tools'], 400).get('skills/pdf-tools'), [4]);
  });

  it('counts a commit where the folder was still a file, as git log does', () => {
    const was = [commit(2, 'notes/SKILL.md'), commit(1, 'notes')];
    assert.deepEqual(commitsTouching(was, ['notes'], 400).get('notes'), [0, 1]);
  });

  it('stops at the newest `most` commits', () => {
    const busy = Array.from({ length: 10 }, (_, i) => commit(10 - i, 'a/SKILL.md'));
    assert.deepEqual(commitsTouching(busy, ['a'], 3).get('a'), [0, 1, 2]);
    assert.deepEqual(commitsTouching(busy, ['never'], 3).get('never'), []);
  });
});

// a tree as git stores it, and as `cat-file --batch` prints it
const tree = (entries: TreeEntry[]) => Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, 'hex')]));
const batch = (objects: [string, string, Buffer][]) => Buffer.concat(objects.flatMap(([oid, type, body]) => [Buffer.from(`${oid} ${type} ${body.length}\n`), body, Buffer.from('\n')]));

describe('git trees', () => {
  const sub: TreeEntry[] = [{ mode: '100755', name: 'fill.py', id: id(0xa1) }];
  const root: TreeEntry[] = [
    { mode: '100644', name: 'LICENSE.txt', id: id(0xb1) },
    { mode: '100644', name: 'SKILL.md', id: id(0xb2) },
    { mode: '120000', name: 'link', id: id(0xb3) },
    { mode: '40000', name: 'scripts', id: id(0xc1) },
    { mode: '160000', name: 'vendored', id: id(0xd1) },
    { mode: '100644', name: '\u6587\u6863 one.md', id: id(0xb4) },
  ];

  it('reads the answer to a batch-check line', () => {
    assert.equal(treeAt(`${id(7)} tree 123`), id(7));
    for (const line of [`${id(7)} blob 123`, `${id(7)}:my tree missing`, 'HEAD:x missing', '', undefined, `${id(7)} tree`]) assert.equal(treeAt(line), undefined, String(line));
  });

  it('reads trees out of cat-file output and skips what is not a tree', () => {
    const trees = new Map<string, TreeEntry[]>();
    const out = Buffer.concat([batch([[id(0xc0), 'tree', tree(root)]]), Buffer.from(`${id(0xee)} missing\n`), batch([[id(0xb2), 'blob', Buffer.from('tree 5\n\0text')], [id(0xc1), 'tree', tree(sub)], [id(0xc2), 'tree', Buffer.alloc(0)]])]);
    parseTrees(out, trees);
    assert.deepEqual([...trees.keys()], [id(0xc0), id(0xc1), id(0xc2)]);
    assert.deepEqual(trees.get(id(0xc0)), root);
    assert.deepEqual(trees.get(id(0xc2)), []);
    assert.deepEqual(root.filter(isFolder).map((e) => e.name), ['scripts']);
  });

  it('lists the files under a tree in git order, links as files and submodules left out', () => {
    const trees = new Map([[id(0xc0), root], [id(0xc1), sub]]);
    assert.deepEqual([...blobsUnder(trees, id(0xc0))], [
      ['LICENSE.txt', id(0xb1)],
      ['SKILL.md', id(0xb2)],
      ['link', id(0xb3)],
      ['scripts/fill.py', id(0xa1)],
      ['\u6587\u6863 one.md', id(0xb4)],
    ]);
  });

  it('fails loudly on a tree it was not given, or output that was cut', () => {
    assert.throws(() => blobsUnder(new Map([[id(0xc0), root]]), id(0xc0)), /was not read/);
    const whole = batch([[id(0xc0), 'tree', tree(root)]]);
    assert.throws(() => parseTrees(whole.subarray(0, whole.length - 30), new Map()), /cut short/);
    assert.throws(() => parseTrees(batch([[id(0xc0), 'tree', Buffer.from('100644 name-without-an-end')]]), new Map()), /not a tree/);
  });
});
