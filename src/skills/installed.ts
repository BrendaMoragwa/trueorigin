// finding the skills already on this machine. agents keep them in a "skills" folder under their
// own dot-folder (~/.claude/skills, .agents/skills, ~/.config/<agent>/skills ...): we look for that
// shape instead of keeping a list of agents. claude code plugins say where they are installed.

import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';

export interface InstalledSkill {
  /** the folder itself, symlinks resolved */
  path: string;
  /** every place it shows up (one copy is often linked into several agents' folders) */
  seenAt: string[];
}

export interface FindOptions {
  home?: string;
  /** a project folder: its .claude/skills, .agents/skills & co */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

// skills/<name>/SKILL.md, and one or two folders deeper for agents that group them (synced/<id>/<name>)
const DEPTH = 3;
const SKIP = new Set(['node_modules', '.git']);

export async function findInstalledSkills({ home = homedir(), cwd, env = process.env }: FindOptions = {}): Promise<InstalledSkill[]> {
  const containers = new Set<string>();
  const add = (p: string | undefined) => p && containers.add(p);

  for (const root of [home, ...(cwd ? [cwd] : [])]) {
    for (const dot of await dirs(root, (n) => n.startsWith('.') && !SKIP.has(n))) {
      add(join(dot, 'skills'));
      for (const sub of await dirs(dot)) add(join(sub, 'skills'));
    }
  }
  const config = env.XDG_CONFIG_HOME || join(home, '.config');
  for (const app of await dirs(config)) add(join(app, 'skills'));
  for (const dir of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) if (dir) add(join(dir, 'skills'));
  for (const plugin of await claudePlugins(env.CLAUDE_CONFIG_DIR || join(home, '.claude'))) add(join(plugin, 'skills'));

  const found = new Map<string, InstalledSkill>();
  for (const container of containers) {
    for (const at of await skillFolders(container)) {
      const real = await realpath(at).catch(() => at);
      const shown = tilde(at, home);
      const known = found.get(real);
      if (!known) found.set(real, { path: real, seenAt: [shown] });
      else if (!known.seenAt.includes(shown)) known.seenAt.push(shown);
    }
  }
  return [...found.values()].sort((a, b) => a.seenAt[0]!.localeCompare(b.seenAt[0]!));
}

/** folders with a SKILL.md, not looking inside one once found */
async function skillFolders(dir: string, depth = 0): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  if (depth > 0 && names.some((n) => n.toLowerCase() === 'skill.md')) return [dir];
  if (depth >= DEPTH) return [];
  // hidden folders (a trash, a sync bucket) aren't loaded by agents
  const subs = await dirs(dir, (n) => !n.startsWith('.') && !SKIP.has(n), names);
  return (await Promise.all(subs.map((s) => skillFolders(s, depth + 1)))).flat();
}

/** child folders, following symlinks: `skills add` links one copy into each agent's folder */
async function dirs(dir: string, keep: (name: string) => boolean = () => true, names?: string[]): Promise<string[]> {
  const list = names ?? (await readdir(dir).catch(() => [] as string[]));
  const out = await Promise.all(
    list.filter(keep).map(async (n) => {
      const p = join(dir, n);
      return (await stat(p).catch(() => undefined))?.isDirectory() ? p : undefined;
    }),
  );
  return out.filter((p): p is string => !!p);
}

/** install folders from claude code's own record, so old versions left in its cache don't count */
async function claudePlugins(claudeDir: string): Promise<string[]> {
  try {
    const record = JSON.parse(await readFile(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, { installPath?: unknown }[]> };
    return Object.values(record.plugins ?? {})
      .flat()
      .map((p) => p?.installPath)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
  } catch {
    return [];
  }
}

function tilde(p: string, home: string): string {
  const rel = relative(home, p);
  return rel && !rel.startsWith('..') && !rel.includes(':') ? `~${sep}${rel}` : p;
}
