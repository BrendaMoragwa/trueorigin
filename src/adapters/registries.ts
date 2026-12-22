// one shape for every package registry: look a package up, get the repos it says it comes from,
// and read the name a repo claims for itself from its manifest file.

import { normalizePypi } from '../core/purl.js';
import { parseRepoUrl, repoSlug } from '../core/repo.js';
import { validName } from '../core/subject.js';
import type { Downloads, HttpClient, PackageEcosystem, RegistryId, RepoRef } from '../core/types.js';
import type { DepsDev } from './depsdev.js';
import { getJson } from './http.js';
import { declaredRepo, EXACT_VERSION, type NpmRegistry } from './npm.js';

export interface RegistryPackage {
  name: string;
  /** the asked-for version, or the latest when none was asked for (or it doesn't exist) */
  version?: string;
  /** an exact version was asked for and the registry doesn't have it */
  versionMissing?: boolean;
  /** when the registry response already includes it (crates.io does) */
  downloads?: Downloads;
  /** declared source repos, most specific field first */
  repos: RepoRef[];
  /** declared repo url that isn't github */
  rawRepo?: string;
  deprecated?: boolean;
  /** registry advertises a build attestation (deps.dev may not have verified it yet) */
  attested?: boolean;
  /** npm's "0.0.1-security" placeholder for removed malware */
  securityHolder?: boolean;
  /** npm's "0.0.0-stage" placeholder, shown while a new upload is still being processed */
  staging?: boolean;
  /** when `version` came out, if the registry response says (npm's doesn't) */
  released?: string;
  /** published under a prefix the registry verified for its owner (nuget) */
  ownerVerified?: boolean;
  /** homepage and docs urls the package lists, for site checks */
  homepages?: string[];
  /** accounts that can publish it, lowercased, when the response includes them */
  owners?: string[];
}

export interface Registry {
  readonly id: RegistryId;
  /** file at a repo's root that declares the package name. gems use .gemspec (ruby code), so no manifest. */
  readonly manifest?: string;
  /** look for the manifest in <name>/ too (cargo and python workspaces often lay it out that way) */
  readonly nestedManifest: boolean;
  /** deps.dev system, when deps.dev verifies this registry's attestations */
  readonly provenanceSystem?: 'npm' | 'pypi';
  /** GitHub "primary language" values worth guessing package names for */
  readonly languages: readonly string[];
  /** `path` is where the file was found, for formats where the file name is the default (.csproj) */
  claimedName(file: string, path?: string): string | undefined;
  /** where in the source repo to look for `name`'s manifest, when it isn't just `manifest` */
  manifestPaths?(name: string): string[];
  lookup(name: string, version?: string): Promise<RegistryPackage | undefined>;
  /** first release of the name. only the registries we check packages on have it */
  created?(name: string): Promise<Date | undefined>;
  /** for registries whose package response doesn't include `owners` */
  owners?(name: string): Promise<string[] | undefined>;
  same(a: string, b: string): boolean;
  /** name to try when all we have is the repo. maven's group id can't be guessed from one */
  guess?(repo: RepoRef): string;
}

/** web urls (not github) a package lists as its homepage or docs, as a spreadable field */
export function homepagesFrom(urls: readonly (string | null | undefined)[]): Pick<RegistryPackage, 'homepages'> {
  const out = [...new Set(urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u) && !/^https?:\/\/(?:www\.)?github\.com\//i.test(u)))];
  return out.length ? { homepages: out } : {};
}

/** github repos from a list of urls, deduped, in order */
export function reposFrom(urls: readonly (string | null | undefined)[]): RepoRef[] {
  const out: RepoRef[] = [];
  for (const u of urls) {
    const r = u ? parseRepoUrl(u) : undefined;
    if (r && !out.some((o) => repoSlug(o) === repoSlug(r))) out.push(r);
  }
  return out;
}

/** `name = "x"` from one of the given [sections] of a toml file. good enough for manifests. */
export function tomlName(text: string, sections: readonly string[]): string | undefined {
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    if (!sections.includes(section)) continue;
    const m = /^\s*name\s*=\s*["']([^"']+)["']/.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

function jsonName(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { name?: unknown; private?: unknown; workspaces?: unknown };
    // private or workspaces = monorepo root, which isn't the package itself
    return typeof j.name === 'string' && j.private !== true && !j.workspaces ? j.name : undefined;
  } catch {
    return undefined;
  }
}

// a repo's manifest is attacker-controlled. a "name" that isn't a valid package name (say, an
// instruction aimed at whatever AI reads our output) is treated as no name at all.
const COMPOSER_NAME = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i;
export const onlyValid = (eco: PackageEcosystem) => (name: string | undefined) => (name && validName(eco, name) ? name : undefined);

/** earliest valid date, as iso */
export function earliest(dates: readonly (string | null | undefined)[]): string | undefined {
  const times = dates.map((d) => Date.parse(d ?? '')).filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.min(...times)).toISOString() : undefined;
}
const asDate = (iso: string | undefined) => (iso ? new Date(iso) : undefined);
/** account names, lowercased, junk dropped */
export const ownerNames = (names: readonly (string | null | undefined)[]): string[] => [...new Set(names.filter((n): n is string => typeof n === 'string' && n.length > 0).map((n) => n.toLowerCase()))];

const enc = encodeURIComponent;

export class NpmSource implements Registry {
  readonly id = 'npm' as const;
  readonly manifest = 'package.json';
  readonly nestedManifest = false; // npm has repository.directory for that
  readonly provenanceSystem = 'npm' as const;
  readonly languages = ['javascript', 'typescript'];
  constructor(
    private readonly npm: NpmRegistry,
    private readonly deps: DepsDev,
  ) {}
  claimedName = (t: string) => onlyValid('npm')(jsonName(t));
  // monorepos without repository.directory usually keep packages in packages/<name>
  manifestPaths = (name: string) => ['package.json', `packages/${name.replace(/^@[^/]+\//, '')}/package.json`];
  same = (a: string, b: string) => a === b;
  guess = (r: RepoRef) => r.repo;
  async lookup(name: string, version?: string): Promise<RegistryPackage | undefined> {
    const m = await this.npm.manifest(name, version);
    if (!m) return undefined;
    const { ref, raw } = declaredRepo(m);
    return {
      name: m.name,
      version: m.version,
      // manifest() falls back to latest; only exact versions count as missing (tags and ranges move)
      ...(version && EXACT_VERSION.test(version) && m.version !== version && { versionMissing: true }),
      repos: ref ? [ref] : [],
      ...(raw && { rawRepo: raw }),
      ...(m.deprecated ? { deprecated: true } : {}),
      ...(m.dist?.attestations ? { attested: true } : {}),
      ...(/-security$/.test(m.version) && ref?.owner === 'npm' && ref.repo === 'security-holder' && { securityHolder: true }),
      ...(/^0.0.0-stage/.test(m.version) && { staging: true }),
      ...homepagesFrom([m.homepage]),
    };
  }
  // deps.dev is much smaller than npm's full packument, but can take a day to index a new package
  async created(name: string): Promise<Date | undefined> {
    const r = await this.deps.releases('npm', name).catch(() => undefined);
    return r?.first ?? this.npm.created(name);
  }
  // the registry's own access list. a version's `maintainers` field comes from the publisher's upload
  // (manifest confusion), so an impersonator could list the real maintainers there.
  async owners(name: string): Promise<string[] | undefined> {
    const accounts = await this.npm.collaborators(name);
    return accounts && ownerNames(accounts);
  }
}

interface PypiFile {
  upload_time_iso_8601?: string;
}

interface PypiJson {
  info: { name: string; version?: string; project_urls?: Record<string, string> | null; home_page?: string | null; download_url?: string | null; yanked?: boolean };
  /** files of this version */
  urls?: PypiFile[];
  /** every version's files (only in the unpinned response) */
  releases?: Record<string, PypiFile[]>;
  ownership?: { organization?: string | null; roles?: { user?: string }[] };
}

export class PypiSource implements Registry {
  readonly id = 'pypi' as const;
  readonly manifest = 'pyproject.toml';
  readonly nestedManifest = true;
  readonly provenanceSystem = 'pypi' as const;
  readonly languages = ['python', 'jupyter notebook'];
  constructor(private readonly http: HttpClient) {}
  claimedName = (t: string) => onlyValid('pypi')(tomlName(t, ['project', 'tool.poetry']));
  same = (a: string, b: string) => normalizePypi(a) === normalizePypi(b);
  guess = (r: RepoRef) => r.repo;
  async lookup(name: string, version?: string): Promise<RegistryPackage | undefined> {
    const pinned = version ? await getJson<PypiJson>(this.http, `https://pypi.org/pypi/${enc(name)}/${enc(version)}/json`) : undefined;
    const j = pinned ?? (await getJson<PypiJson>(this.http, `https://pypi.org/pypi/${enc(name)}/json`));
    if (!j) return undefined;
    const urls = j.info.project_urls ?? {};
    // "Source"/"Repository" style keys first, then everything else
    const keyed = Object.entries(urls).sort(([a], [b]) => rank(a) - rank(b)).map(([, u]) => u);
    const released = earliest((j.urls ?? []).map((u) => u.upload_time_iso_8601));
    const org = j.ownership?.organization;
    const owners = ownerNames([...(j.ownership?.roles ?? []).map((r) => r.user), org && `org:${org}`]);
    return {
      name: j.info.name,
      ...(j.info.version && { version: j.info.version }),
      ...(version && !pinned && { versionMissing: true }),
      repos: reposFrom([...keyed, j.info.home_page, j.info.download_url]),
      ...(released && { released }),
      ...(owners.length && { owners }),
      // not every project url is a site of theirs (funding, chat, twitter), so only home and docs keys
      ...homepagesFrom([
        j.info.home_page,
        ...Object.entries(urls)
          .filter(([k]) => /home|doc|website/i.test(k))
          .sort(([a], [b]) => Number(/doc/i.test(a)) - Number(/doc/i.test(b))) // homepage before docs
          .map(([, u]) => u),
      ]),
    };
  }
  // same url as an unpinned lookup, so normally a cache hit
  async created(name: string): Promise<Date | undefined> {
    const j = await getJson<PypiJson>(this.http, `https://pypi.org/pypi/${enc(name)}/json`);
    return asDate(earliest(Object.values(j?.releases ?? {}).flat().map((f) => f.upload_time_iso_8601)));
  }
}

const rank = (key: string) => (/source|repo|code|github/i.test(key) ? 0 : 1);

interface CrateJson {
  crate: {
    name: string;
    max_stable_version?: string | null;
    max_version?: string;
    repository?: string | null;
    homepage?: string | null;
    documentation?: string | null;
    recent_downloads?: number | null;
    created_at?: string;
  };
  versions?: { num?: string; created_at?: string }[];
}

export class CargoSource implements Registry {
  readonly id = 'cargo' as const;
  readonly manifest = 'Cargo.toml';
  readonly nestedManifest = true;
  readonly languages = ['rust'];
  constructor(private readonly http: HttpClient) {}
  claimedName = (t: string) => onlyValid('cargo')(tomlName(t, ['package']));
  // crates.io treats - and _ as the same, case-insensitively
  same = (a: string, b: string) => a.toLowerCase().replace(/_/g, '-') === b.toLowerCase().replace(/_/g, '-');
  guess = (r: RepoRef) => r.repo;
  async lookup(name: string, version?: string): Promise<RegistryPackage | undefined> {
    const [j, exact] = await Promise.all([
      getJson<CrateJson>(this.http, `https://crates.io/api/v1/crates/${enc(name)}`),
      version ? getJson<{ version?: unknown }>(this.http, `https://crates.io/api/v1/crates/${enc(name)}/${enc(version)}`) : undefined,
    ]);
    if (!j) return undefined;
    const c = j.crate;
    // like the other registries: the asked-for version if it exists, otherwise the latest
    const found = !!version && !!exact?.version;
    const resolved = found ? version : (c.max_stable_version ?? c.max_version);
    const downloads = c.recent_downloads ? { count: c.recent_downloads, period: 'quarter' as const } : undefined; // "recent" = 90 days
    const released = earliest([j.versions?.find((v) => v.num === resolved)?.created_at]);
    return {
      name: c.name,
      ...(resolved && { version: resolved }),
      ...(version && !found && { versionMissing: true }),
      ...(downloads && { downloads }),
      repos: reposFrom([c.repository, c.homepage]),
      ...(released && { released }),
      ...homepagesFrom([c.homepage, c.documentation]),
    };
  }
  async created(name: string): Promise<Date | undefined> {
    const j = await getJson<CrateJson>(this.http, `https://crates.io/api/v1/crates/${enc(name)}`);
    return asDate(earliest([j?.crate.created_at]));
  }
  async owners(name: string): Promise<string[] | undefined> {
    const j = await getJson<{ users?: { login?: string }[] }>(this.http, `https://crates.io/api/v1/crates/${enc(name)}/owners`);
    return j ? ownerNames(j.users?.map((u) => u.login) ?? []) : undefined;
  }
}

interface GemJson {
  name: string;
  version?: string;
  source_code_uri?: string | null;
  homepage_uri?: string | null;
  bug_tracker_uri?: string | null;
  version_created_at?: string;
}

export class GemSource implements Registry {
  readonly id = 'gem' as const;
  readonly nestedManifest = false;
  readonly languages = ['ruby'];
  constructor(private readonly http: HttpClient) {}
  claimedName = () => undefined;
  same = (a: string, b: string) => a === b;
  guess = (r: RepoRef) => r.repo;
  async lookup(name: string) {
    const j = await getJson<GemJson>(this.http, `https://rubygems.org/api/v1/gems/${enc(name)}.json`);
    if (!j) return undefined;
    const released = earliest([j.version_created_at]);
    return {
      name: j.name,
      ...(j.version && { version: j.version }),
      repos: reposFrom([j.source_code_uri, j.homepage_uri, j.bug_tracker_uri]),
      ...(released && { released }),
      ...homepagesFrom([j.homepage_uri]),
    };
  }
}

interface PackagistJson {
  packages?: Record<string, { version?: string; time?: string; source?: { url?: string }; homepage?: string; support?: { source?: string } }[]>;
}

export class ComposerSource implements Registry {
  readonly id = 'composer' as const;
  readonly manifest = 'composer.json';
  readonly nestedManifest = false;
  readonly languages = ['php'];
  constructor(private readonly http: HttpClient) {}
  claimedName = (t: string) => {
    const n = jsonName(t);
    return n && COMPOSER_NAME.test(n) ? n : undefined;
  };
  same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  guess = (r: RepoRef) => `${r.owner}/${r.repo}`;
  async lookup(name: string) {
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(name)) return undefined;
    const [vendor, pkg] = name.toLowerCase().split('/');
    const j = await getJson<PackagistJson>(this.http, `https://repo.packagist.org/p2/${enc(vendor!)}/${enc(pkg!)}.json`);
    const latest = j?.packages?.[name.toLowerCase()]?.[0];
    if (!latest) return undefined;
    const released = earliest([latest.time]);
    return {
      name: name.toLowerCase(),
      ...(latest.version && { version: latest.version }),
      repos: reposFrom([latest.source?.url, latest.support?.source, latest.homepage]),
      ...(released && { released }),
      ...homepagesFrom([latest.homepage]),
    };
  }
}
