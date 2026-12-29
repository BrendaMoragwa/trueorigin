// finding the skills already on this machine. agents keep them in a "skills" folder under their
// own dot-folder (~/.claude/skills, .agents/skills, ~/.config/<agent>/skills ...): we look for that
// shape instead of keeping a list of agents. claude code plugins say where they are installed.

import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { frontMatter } from './frontmatter.js';

export interface InstalledSkill {
  /** the folder itself, symlinks resolved */
  path: string;
  /** every place it shows up (one copy is often linked into several agents' folders) */
  seenAt: string[];
  /** the claude code plugin it came with. the agent calls such a skill plugin:name */
  plugin?: string;
}

export interface FindOptions {
  home?: string;
  /** a project folder: its .claude/skills, .agents/skills & co */
  cwd?: string;
  /** the folders above cwd too. an agent started in a subfolder still loads the project's skills */
  above?: boolean;
  env?: NodeJS.ProcessEnv;
}

// skills/<name>/SKILL.md, and one or two folders deeper for agents that group them (synced/<id>/<name>)
const DEPTH = 3;
const SKIP = new Set(['node_modules', '.git']);

// far enough up for any real project, and a stop for a path that never reaches home
const MAX_ABOVE = 12;

export async function findInstalledSkills({ home = homedir(), cwd, above, env = process.env }: FindOptions = {}): Promise<InstalledSkill[]> {
  // skills folder -> the plugin it belongs to, if any
  const containers = new Map<string, string | undefined>();
  const add = (p: string | undefined, plugin?: string) => p && !containers.has(p) && containers.set(p, plugin);

  for (const root of new Set([home, ...(cwd ? [cwd, ...(above ? parents(cwd, home) : [])] : [])])) {
    for (const dot of await dirs(root, (n) => n.startsWith('.') && !SKIP.has(n))) {
      add(join(dot, 'skills'));
      for (const sub of await dirs(dot)) add(join(sub, 'skills'));
    }
  }
  const config = env.XDG_CONFIG_HOME || join(home, '.config');
  for (const app of await dirs(config)) add(join(app, 'skills'));
  for (const dir of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) if (dir) add(join(dir, 'skills'));
  for (const [name, path] of await claudePlugins(env.CLAUDE_CONFIG_DIR || join(home, '.claude'))) add(join(path, 'skills'), name);

  const found = new Map<string, InstalledSkill>();
  for (const [container, plugin] of containers) {
    for (const at of await skillFolders(container)) {
      const real = await realpath(at).catch(() => at);
      const shown = tilde(at, home);
      const known = found.get(real);
      if (!known) found.set(real, { path: real, seenAt: [shown], ...(plugin && { plugin }) });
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

/** [plugin name, install folder] from claude code's own record, so old versions left in its cache don't count */
async function claudePlugins(claudeDir: string): Promise<[string, string][]> {
  try {
    const record = JSON.parse(await readFile(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, { installPath?: unknown }[]> };
    // keyed name@marketplace
    return Object.entries(record.plugins ?? {}).flatMap(([key, installs]) =>
      installs.flatMap((p): [string, string][] => (typeof p?.installPath === 'string' && p.installPath ? [[key.split('@')[0]!, p.installPath]] : [])),
    );
  } catch {
    return [];
  }
}

/** the folders above `dir`, nearest first, stopping short of home and of the drive's root */
function parents(dir: string, home: string): string[] {
  const out: string[] = [];
  // started in home itself: what's above it is other people's folders
  if (dir === home) return out;
  for (let at = dirname(dir); out.length < MAX_ABOVE && at !== home && at !== dirname(at); at = dirname(at)) out.push(at);
  return out;
}

/**
 * the folders a skill the agent is about to load could come from. the agent gives a name and no
 * path: `plugin:name` for a plugin's skill, a bare name for one in a skills folder. a skill is
 * named by its folder, or by the name in its SKILL.md, so both count. empty when it's none of the
 * ones on disk, which is what a skill built into the agent looks like.
 */
export async function skillsNamed(called: string, opts: FindOptions = {}): Promise<string[]> {
  const cut = called.lastIndexOf(':');
  const plugin = cut < 0 ? undefined : called.slice(0, cut);
  const name = called.slice(cut + 1).toLowerCase();
  const all = await findInstalledSkills(opts);
  const ofPlugin = plugin === undefined ? [] : all.filter((s) => s.plugin === plugin);
  // a prefix that isn't a plugin on record is some other grouping: claude's synced skills are called
  // anthropic-skills:pdf and sit in a plain skills folder. unknown prefix, so every plain skill of that name counts
  const scope = ofPlugin.length ? ofPlugin : all.filter((s) => !s.plugin);
  const byFolder = scope.filter((s) => basename(s.path).toLowerCase() === name);
  // only opened when no folder has the name: one small read per skill
  const hits = byFolder.length ? byFolder : await filterAsync(scope, async (s) => (await declaredName(s.path)) === name);
  return hits.map((s) => s.path);
}

async function declaredName(dir: string): Promise<string | undefined> {
  const file = (await readdir(dir).catch(() => [] as string[])).find((n) => n.toLowerCase() === 'skill.md');
  const text = file && (await readFile(join(dir, file), 'utf8').catch(() => undefined));
  return text ? frontMatter(text).fields.get('name')?.toLowerCase() : undefined;
}

async function filterAsync<T>(items: readonly T[], keep: (item: T) => Promise<boolean>): Promise<T[]> {
  const kept = await Promise.all(items.map(keep));
  return items.filter((_, i) => kept[i]);
}

function tilde(p: string, home: string): string {
  const rel = relative(home, p);
  return rel && !rel.startsWith('..') && !rel.includes(':') ? `~${sep}${rel}` : p;
}
