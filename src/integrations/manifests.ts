// a project's dependency files -> trueorigin inputs.
// only files with these names are ever read: an agent can point scan at any path, and a
// requirements parser run over ~/.ssh/id_rsa would send its lines to pypi as package names.

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pomCoordinates, xmlTag } from '../core/pom.js';
import { normalizePypi } from '../core/purl.js';
import { parseSubject } from '../core/subject.js';
import { pipSpecToInput, type InstallTargets } from './commands.js';
import { isLockfile, lockfileDeps } from './lockfiles.js';
import { DOTNET_PROJECT, isManifest, isMcpConfig, REQUIREMENTS } from './manifest-names.js';
import { mcpServersIn } from './mcp-config.js';
import { depToInput } from './npm-args.js';
import { inlineTable, tomlEntries, tomlString, tomlStrings } from './toml.js';

const MAX_BYTES = 1024 * 1024;
// lockfiles of big apps run to several MB
const MAX_LOCK_BYTES = 32 * 1024 * 1024;
// gradle keeps its version catalog one level down, and some editors keep their mcp servers in their own folder
const NESTED = ['gradle/libs.versions.toml', '.cursor/mcp.json', '.vscode/mcp.json'];
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const LISTED = 'package.json, requirements*.txt, pyproject.toml, Cargo.toml, *.csproj, packages.config, pom.xml, build.gradle or .mcp.json';

export interface Dependency {
  input: string;
  /** dependency files that list it, relative to where the scan started */
  files: string[];
}

export interface ReadOptions {
  /** also read lockfiles: every package an install pulls in, at its exact version */
  lockfiles?: boolean;
}

export class ManifestError extends Error {
  override name = 'ManifestError';
}

/** dependencies from a project dir (its top-level dependency files) or from one file */
export async function projectDependencies(path: string, { lockfiles = false }: ReadOptions = {}): Promise<{ files: string[]; deps: Dependency[] }> {
  const target = resolve(path);
  const info = await stat(target).catch(() => undefined);
  if (!info) throw new ManifestError(`No such file or folder: ${path}`);

  let files: string[];
  const wanted = (f: string) => isManifest(f) || (lockfiles && isLockfile(f));
  if (info.isDirectory()) {
    const nested = (await Promise.all(NESTED.map(async (f) => ((await stat(join(target, f)).catch(() => undefined))?.isFile() ? f : undefined)))).filter((f): f is string => !!f);
    files = [...(await readdir(target)).filter(wanted).sort(), ...nested].map((f) => join(target, f));
    if (!files.length) throw new ManifestError(`No dependency files in ${path} (looked for ${LISTED}${lockfiles ? ', and lockfiles' : ''})`);
  } else {
    // naming a lockfile is asking for it, no flag needed
    if (!isManifest(target) && !isLockfile(target)) throw new ManifestError(`Not a dependency file: ${path} (use ${LISTED}, or a lockfile)`);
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
  return { files: read, deps: preferPinned([...byInput].map(([input, from]) => ({ input, files: [...from] }))) };
}

// a lockfile's exact version says more than a manifest's range, so `axios` from package.json gives
// way to `axios@1.7.2` from the lock. direct dependencies stay first, so a capped scan keeps them.
function preferPinned(deps: Dependency[]): Dependency[] {
  const groups = new Map<string, { pinned: Dependency[]; loose: Dependency[] }>();
  const rest: Dependency[] = [];
  for (const d of deps) {
    const id = identity(d.input);
    if (!id) {
      rest.push(d);
      continue;
    }
    const g = groups.get(id.key) ?? { pinned: [], loose: [] };
    (id.pinned ? g.pinned : g.loose).push(d);
    groups.set(id.key, g);
  }
  const out: Dependency[] = [...rest];
  for (const { pinned, loose } of groups.values()) {
    if (!pinned.length) out.push(...loose);
    else if (pinned.length === 1) out.push({ ...pinned[0]!, files: [...new Set([...loose.flatMap((l) => l.files), ...pinned[0]!.files])] });
    else out.push(...pinned); // several versions of one package: each gets checked
  }
  const direct = (d: Dependency) => d.files.some((f) => !isLockfile(f));
  return [...out.filter(direct), ...out.filter((d) => !direct(d))];
}

/** one package whatever its version or spelling (Flask, flask==3.0), for comparing dependency lists */
export const dependencyKey = (input: string): string => identity(input)?.key ?? input;

function identity(input: string): { key: string; pinned: boolean } | undefined {
  try {
    const s = parseSubject(input);
    return { key: `${s.ecosystem}:${s.ecosystem === 'pypi' ? normalizePypi(s.name) : s.name.toLowerCase()}`, pinned: !!s.version };
  } catch {
    return undefined;
  }
}

export async function dependenciesOf(file: string, root = dirname(file)): Promise<string[]> {
  const name = basename(file);
  if (REQUIREMENTS.test(name)) return requirementsInputs(file, root);
  const text = await readText(file, isLockfile(name) ? MAX_LOCK_BYTES : MAX_BYTES);
  return text === undefined ? [] : dependenciesIn(file, text, root);
}

/** the same for a file's text, such as what an edit would leave in it. -r includes still come from disk. */
export async function dependenciesIn(file: string, text: string, root = dirname(file)): Promise<string[]> {
  const name = basename(file);
  if (REQUIREMENTS.test(name)) return requirementsIn(resolve(file), text, root, new Set([resolve(file)]));
  if (isLockfile(name)) return lockfileDeps(name, text);
  if (name === 'package.json') return packageJsonDeps(text);
  if (name === 'pyproject.toml') return pyprojectDeps(text);
  if (name === 'Cargo.toml') return cargoDeps(text);
  if (name === 'pom.xml') return pomDeps(text);
  if (name === 'build.gradle' || name === 'build.gradle.kts') return gradleDeps(text);
  if (name === 'libs.versions.toml') return versionCatalogDeps(text);
  if (DOTNET_PROJECT.test(name) || name === 'packages.config' || name === 'Directory.Packages.props') return dotnetDeps(text);
  if (isMcpConfig(name)) return mcpServersIn(text);
  return [];
}

/**
 * everything an install command would pull in: what it names, plus package.json or -r files
 * when it reads those. leftover shell tokens that aren't package names are dropped.
 */
export async function installInputs(t: InstallTargets, cwd: string | undefined): Promise<string[]> {
  const [pkg, reqs] = cwd
    ? await Promise.all([t.readsPackageJson ? packageJsonInputs(cwd) : [], Promise.all(t.requirementFiles.map((f) => requirementsInputs(resolve(cwd, f), cwd)))])
    : [[], []];
  return unique([...t.inputs, ...pkg, ...reqs.flat()]).filter((i) => identity(i) !== undefined);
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
  return text === undefined ? [] : requirementsIn(path, text, root, seen);
}

async function requirementsIn(path: string, text: string, root: string, seen: Set<string>): Promise<string[]> {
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
  // workspace = true just points at the root Cargo.toml, which lists it itself
  if (fields.has('path') || fields.get('workspace')?.trim() === 'true') return undefined;
  const git = tomlString(fields.get('git'));
  if (git) return /github\.com[:/]/i.test(git) ? git : undefined;
  if (fields.has('registry')) return undefined; // a private registry, not crates.io
  const name = tomlString(fields.get('package')) || key;
  return /^[A-Za-z][\w-]{0,63}$/.test(name) ? `cargo:${name}` : undefined;
}

// --- .net and java. versions only count when they're plain: ranges, wildcards and ${props}
// can't be checked as one version, so those dependencies are checked by name.

const XML_COMMENT = /<!--[\s\S]*?-->/g;
const attr = (attrs: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)?.[1];
const plainVersion = (v: string | undefined) => (v && /^\w[\w.+-]*$/.test(v) ? v : undefined);
const pinned = (prefix: string, name: string, version: string | undefined) => (plainVersion(version) ? `${prefix}${name}@${version}` : `${prefix}${name}`);

/** <PackageReference>, <PackageVersion> (Directory.Packages.props) and packages.config's <package> */
export function dotnetDeps(xml: string): string[] {
  const out: (string | undefined)[] = [];
  for (const m of xml.replace(XML_COMMENT, '').matchAll(/<(PackageReference|PackageVersion|package)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g)) {
    const id = attr(m[2]!, 'Include') ?? attr(m[2]!, 'Update') ?? attr(m[2]!, 'id');
    if (!id || !/^\w[\w.-]{0,99}$/.test(id)) continue; // $(Property) references and the like
    out.push(pinned('nuget:', id, attr(m[2]!, 'Version') ?? (m[3] && xmlTag(m[3], 'Version'))));
  }
  return unique(out);
}

/**
 * <dependency> entries, with ${property} versions filled in from the pom's own <properties>.
 * dependencies in the project's own group are its other modules, which may not be published.
 */
export function pomDeps(text: string): string[] {
  const xml = text.replace(XML_COMMENT, '');
  const props = new Map<string, string>();
  const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(xml)?.[1] ?? '';
  for (const m of propsBlock.matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props.set(m[1]!, m[2]!);
  const fill = (v: string | undefined) => v?.replace(/\$\{([\w.-]+)\}/g, (all, k: string) => props.get(k) ?? all);

  const ownGroup = pomCoordinates(xml)?.split(':')[0];
  // plugins pull in build tooling, not the app's dependencies
  const body = xml.replace(/<plugins>[\s\S]*?<\/plugins>/g, '');
  const out: (string | undefined)[] = [];
  for (const m of body.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const g = fill(xmlTag(m[1]!, 'groupId'));
    const a = fill(xmlTag(m[1]!, 'artifactId'));
    if (!g || !a || g === ownGroup || g.includes('${') || xmlTag(m[1]!, 'scope') === 'system') continue;
    out.push(mavenInput(g, a, fill(xmlTag(m[1]!, 'version'))));
  }
  return unique(out);
}

const GRADLE_CONFIG = 'implementation|api|compileOnly|runtimeOnly|testImplementation|testCompileOnly|testRuntimeOnly|annotationProcessor|kapt|ksp|classpath|compile|testCompile|developmentOnly';
const GRADLE_DEP = new RegExp(`\\b(?:${GRADLE_CONFIG})\\s*\\(?\\s*(?:(?:enforced)?[Pp]latform\\s*\\(\\s*)?["']([\\w.-]+):([\\w.-]+)(?::([^"':@]+))?["']`, 'g');

/** "group:artifact:version" strings in dependency blocks. project(":core") and catalog refs are skipped */
export function gradleDeps(text: string): string[] {
  return unique([...text.matchAll(GRADLE_DEP)].map((m) => mavenInput(m[1]!, m[2]!, m[3])));
}

/** gradle/libs.versions.toml: [libraries] with module = "g:a", or group/name, and version or version.ref */
export function versionCatalogDeps(text: string): string[] {
  const entries = tomlEntries(text);
  const versions = new Map(entries.filter((e) => e.section === 'versions').map((e) => [e.key, tomlString(e.value)]));
  return unique(
    entries
      .filter((e) => e.section === 'libraries')
      .map((e) => {
        const short = /^["']([\w.-]+):([\w.-]+)(?::([^"']+))?["']$/.exec(e.value.trim());
        if (short) return mavenInput(short[1]!, short[2]!, short[3]);
        const t = inlineTable(e.value);
        const [g, a] = tomlString(t.get('module'))?.split(':') ?? [tomlString(t.get('group')), tomlString(t.get('name'))];
        const ref = tomlString(t.get('version.ref'));
        return g && a ? mavenInput(g, a, tomlString(t.get('version')) ?? (ref ? versions.get(ref) : undefined)) : undefined;
      }),
  );
}

function mavenInput(group: string, artifact: string, version: string | undefined): string | undefined {
  if (!/^\w[\w.-]*$/.test(group) || !/^\w[\w.-]*$/.test(artifact)) return undefined;
  // [1.0,2.0) ranges and 1.+ dynamic versions aren't one version
  return pinned('maven:', `${group}:${artifact}`, version && /^[\w][\w.-]*$/.test(version) ? version : undefined);
}

export async function readText(file: string, max = MAX_BYTES): Promise<string | undefined> {
  try {
    if ((await stat(file)).size > max) return undefined;
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

const unique = (xs: readonly (string | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))];
