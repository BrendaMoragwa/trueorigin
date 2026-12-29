import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { findInstalledSkills } from '../src/skills/installed.js';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'trueorigin-installed-'));
  dirs.push(root);
  for (const [p, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), body);
  }
  return root;
}

const skill = '---\nname: x\ndescription: y\n---\n';

describe('installed skills', () => {
  it('finds skills in any agent folder, and counts a linked copy once', async () => {
    const home = await tree({
      '.agents/skills/pdf/SKILL.md': skill,
      '.agents/skills/pdf/scripts/run.py': 'print(1)\n',
      '.claude/skills/synced/abc/docx/SKILL.md': skill,
      '.claude/skills/.trash/123/old/SKILL.md': skill,
      '.config/someagent/skills/notes/SKILL.md': skill,
      '.npm/_cacache/index': '',
      'projects/app/skills/not-installed/SKILL.md': skill,
    });
    // `skills add` keeps one copy and links it into each agent's folder. junctions need no admin on windows
    await mkdir(join(home, '.cursor', 'skills'), { recursive: true });
    await symlink(join(home, '.agents', 'skills', 'pdf'), join(home, '.cursor', 'skills', 'pdf'), 'junction');

    const found = await findInstalledSkills({ home, env: {} });
    const seen = found.map((s) => s.seenAt.map((p) => p.replaceAll('\\', '/')).sort());
    assert.deepEqual(seen, [['~/.agents/skills/pdf', '~/.cursor/skills/pdf'], ['~/.claude/skills/synced/abc/docx'], ['~/.config/someagent/skills/notes']]);
  });

  it('reads claude code plugins from its own record, not every version left in its cache', async () => {
    const home = await tree({
      '.claude/plugins/cache/m/p/1.0.0/skills/old/SKILL.md': skill,
      '.claude/plugins/cache/m/p/2.0.0/skills/new/SKILL.md': skill,
    });
    const record = { version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/m/p/2.0.0') }] } };
    await writeFile(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify(record));
    const found = await findInstalledSkills({ home, env: {} });
    assert.deepEqual(found.map((s) => s.seenAt[0]!.replaceAll('\\', '/')), ['~/.claude/plugins/cache/m/p/2.0.0/skills/new']);
  });

  it("includes the project's own skill folders", async () => {
    const home = await tree({});
    const project = await tree({ '.claude/skills/deploy/SKILL.md': skill, 'src/skills/fixture/SKILL.md': skill });
    const found = await findInstalledSkills({ home, cwd: project, env: {} });
    assert.equal(found.length, 1);
    assert.match(found[0]!.path, /deploy$/);
  });
});
