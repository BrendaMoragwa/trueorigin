// reads a project's dependency files into trueorigin inputs. direct dependencies only: a lockfile
// lists every transitive package, which is thousands of lookups for an ordinary app.
//
// only files with these names are ever read. scan can be pointed at a path by an agent, and a
// "requirements" parser run over ~/.ssh/id_rsa would send its lines to pypi as package names.

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { depToInput } from './npm-args.js';
import { pipSpecToInput } from './commands.js';

const MAX_BYTES = 1024 * 1024;
const REQUIREMENTS = /^requirements[\w.-]*\.(?:txt|in)$/i;
const FIXED = new Set(['package.json', 'pyproject.toml', 'Cargo.toml']);
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

export const isManifest = (file: string): boolean => FIXED.has(basename(file)) || REQUIREMENTS.test(basename(file));

export interface Dependency {
  input: string;
  /** manifest files that list it, relative to where the scan started */
  files: string[];
}

export class ManifestError extends Error {
  override name = 'ManifestError';
}

/** dependencies from a project dir (its top-level manifests) or from one manifest file */
export async function projectDependencies(path: string): Promise<{ files: string[]; deps: Dependency[] }> {
  const target = resolve(path);
  const info = await stat(target).catch(() => undefined);
  if (!info) throw new ManifestError(`No such file or folder: ${path}`);

  let files: string[];
  if (info.isDirectory()) {
    files = (await readdir(target)).filter(isManifest).sort().map((f) => join(target, f));
    if (!files.length) throw new ManifestError(`No dependency files in ${path} (looked for package.json, requirements*.txt, pyproject.toml, Cargo.toml)`);
  } else {
    if (!isManifest(target)) throw new ManifestError(`Not a dependency file: ${path} (use package.json, requirements*.txt, pyproject.toml or Cargo.toml)`);
    files = [target];
  }

  const root = info.isDirectory() ? target : dirname(target);
  const byInput = new Map<string, Set<string>>();
  const read: string[] = [];
  for (const file of files) {
    const shown = relative(root, file) || basename(file);
    read.push(shown);
    for (const input of await dependenciesOf(file, root)) byInput.set(input, (byInput.get(input) ?? new Set()).add(shown));
  }
  return { files: read, deps: [...byInput].map(([input, from]) => ({ input, files: [...from] })) };
}

export async function dependenciesOf(file: string, root = dirname(file)): Promise<string[]> {
  const name = basename(file);
  if (REQUIREMENTS.test(name)) return requirementsInputs(file, root);
  const text = await readText(file);
  if (text === undefined) return [];
  if (name === 'package.json') return packageJsonDeps(text);
  if (name === 'pyproject.toml') return pyprojectDeps(text);
  if (name === 'Cargo.toml') return cargoDeps(text);
  return [];
}

/** dependencies a bare `npm install` would pull in */
export async function packageJsonInputs(cwd: string): Promise<string[]> {
  const text = await readText(join(cwd, 'package.json'));
  return text === undefined ? [] : packageJsonDeps(text);
}

export function packageJsonDeps(text: string): string[] {
  let pkg: Partial<Record<(typeof DEP_FIELDS)[number], Record<string, unknown>>>;
  try {
    pkg = JSON.parse(text);
  } catch {
    return [];
  }
  const all = DEP_FIELDS.flatMap((f) => Object.entries(pkg[f] ?? {}).map(([n, r]) => depToInput(n, String(r))));
  return unique(all);
}

/**
 * a pip requirements file, following -r includes (pip resolves those relative to the including file).
 * includes have to be .txt/.in files under `root`: the file itself may come from a cloned repo.
 */
export async function requirementsInputs(file: string, root = dirname(file), seen = new Set<string>()): Promise<string[]> {
  const path = resolve(file);
  const rel = relative(resolve(root), path);
  if (rel.startsWith('..') || isAbsolute(rel) || !/\.(?:txt|in)$/i.test(path)) return []; // isAbsolute: another drive on windows
  if (seen.has(path) || seen.size >= 20) return []; // include loops, or a silly amount of nesting
  seen.add(path);
  const text = await readText(path);
  if (text === undefined) return [];

  const out: string[] = [];
  for (const line of requirementLines(text)) {
    const include = /^(?:-r|--requirement)(?:\s*=\s*|\s+)(\S+)$/.exec(line)?.[1];
    if (include) {
      out.push(...(await requirementsInputs(join(dirname(path), include), root, seen)));
      continue;
    }
    const editable = /^(?:-e|--editable)(?:\s*=\s*|\s+)(\S+)$/.exec(line)?.[1];
    if (editable) {
      if (/github\.com[:/]/i.test(editable)) out.push(...unique([pipSpecToInput(editable)]));
      continue;
    }
    if (line.startsWith('-')) continue; // -c, -i, --index-url and other options
    const input = requirementToInput(line);
    if (input) out.push(input);
  }
  return unique(out);
}

/** logical lines: continuations joined, comments and blank lines dropped */
function requirementLines(text: string): string[] {
  return text
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.replace(/(?:^|\s)#.*$/, '').trim())
    .filter(Boolean);
}

// "name[extra]>=1 ; python_version < '3.9' --hash=sha256:..." and "name @ git+https://..."
function requirementToInput(line: string): string | undefined {
  const spec = line.split(/\s+--/)[0]!.split(';')[0]!.trim();
  const direct = /^[A-Za-z0-9][\w.-]*(?:\[[^\]]*\])?\s*@\s*(\S+)$/.exec(spec);
  return pipSpecToInput(direct ? direct[1]! : spec.replace(/\s+/g, ''));
}

/** pep 621 [project] dependencies, optional-dependencies and dependency-groups, plus poetry tables */
export function pyprojectDeps(text: string): string[] {
  const out: (string | undefined)[] = [];
  for (const { section, key, value } of tomlEntries(text)) {
    if ((section === 'project' && key === 'dependencies') || section === 'project.optional-dependencies' || section === 'dependency-groups') {
      // dependency-groups can hold { include-group = "x" } tables, which aren't packages
      for (const spec of tomlStrings(value.replace(/\{[^}]*\}/g, ''))) out.push(requirementToInput(spec));
    } else if (/^tool\.poetry\.(?:dev-dependencies|dependencies|group\.[^.]+\.dependencies)$/.test(section) && key !== 'python') {
      const git = /\bgit\s*=\s*["']([^"']+)["']/.exec(value)?.[1];
      if (git) out.push(/github\.com[:/]/i.test(git) ? pipSpecToInput(git) : undefined);
      else if (!/\b(?:path|url)\s*=/.test(value)) out.push(pipSpecToInput(key));
    }
  }
  return unique(out);
}

const CARGO_SECTION = /^(?:workspace\.|target\..+\.)?(?:dev-|build-)?dependencies$/;

/** every [*dependencies] table, inline ({ version = ... }) or as [dependencies.name] */
export function cargoDeps(text: string): string[] {
  const out: (string | undefined)[] = [];
  const tables = new Map<string, Map<string, string>>(); // [dependencies.serde] style, keyed by section
  for (const { section, key, value } of tomlEntries(text)) {
    if (CARGO_SECTION.test(section)) out.push(cargoDep(key, value.trim().startsWith('{') ? inlineTable(value) : new Map()));
    else {
      const m = /^(.*dependencies)\.([^.]+)$/.exec(section);
      if (m && CARGO_SECTION.test(m[1]!)) tables.set(section, (tables.get(section) ?? new Map()).set(key, value));
    }
  }
  for (const [section, fields] of tables) out.push(cargoDep(section.slice(section.lastIndexOf('.') + 1), fields));
  return unique(out);
}

function cargoDep(key: string, fields: ReadonlyMap<string, string>): string | undefined {
  const str = (k: string) => fields.get(k) && tomlStrings(fields.get(k)!)[0];
  // workspace = true just points at the root Cargo.toml, which lists it itself
  if (fields.has('path') || fields.get('workspace')?.trim() === 'true') return undefined;
  const git = str('git');
  if (git) return /github\.com[:/]/i.test(git) ? git : undefined;
  if (fields.has('registry')) return undefined; // a private registry, not crates.io
  const name = str('package') || key;
  return /^[A-Za-z][\w-]{0,63}$/.test(name) ? `cargo:${name}` : undefined;
}

// --- just enough toml for manifests: [sections], key = value, values spanning lines ([...], {...})

interface TomlEntry {
  section: string;
  key: string;
  value: string;
}

function tomlEntries(text: string): TomlEntry[] {
  const out: TomlEntry[] = [];
  const lines = text.split(/\r?\n/);
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]!).trim();
    if (!line) continue;
    const header = /^\[([^[\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.split('.').map((p) => p.trim().replace(/^["']|["']$/g, '')).join('.');
      continue;
    }
    const kv = /^("[^"]+"|'[^']+'|[\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2]!;
    // keep reading until brackets and braces balance
    while (depth(value) > 0 && i + 1 < lines.length) value += `\n${stripComment(lines[++i]!)}`;
    out.push({ section, key: kv[1]!.replace(/^["']|["']$/g, ''), value });
  }
  return out;
}

/** bracket/brace depth outside strings */
function depth(s: string): number {
  let d = 0;
  let quote = '';
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') d++;
    else if (ch === ']' || ch === '}') d--;
  }
  return d;
}

function stripComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** the string literals in a value: "a" or ["a", 'b'] */
function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!);
}

/** { version = "1", package = "x" } -> map of raw values */
function inlineTable(value: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of value.matchAll(/([\w-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\[[^\]]*\]|[^,}\s]+)/g)) out.set(m[1]!, m[2]!);
  return out;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    if ((await stat(file)).size > MAX_BYTES) return undefined;
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

const unique = (xs: readonly (string | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))];
