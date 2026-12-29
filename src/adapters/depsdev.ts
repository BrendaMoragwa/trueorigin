import { parseRepoUrl, repoSlug } from '../core/repo.js';
import type { HttpClient, Provenance, RepoRef } from '../core/types.js';
import { getJson } from './http.js';

// deps.dev already verifies npm/pypi attestations against sigstore, so we use its `verified` flag
// instead of pulling in a sigstore client. https://docs.deps.dev/api/v3/
const BASE = 'https://api.deps.dev/v3';

interface AttestationJson {
  sourceRepository?: string;
  verified?: boolean;
}

export interface VersionJson {
  publishedAt?: string;
  slsaProvenances?: AttestationJson[];
  attestations?: AttestationJson[];
  links?: { label?: string; url?: string }[];
}

interface PackageJson {
  versions?: { versionKey?: { version?: string }; publishedAt?: string; isDefault?: boolean }[];
}

export interface DatedVersion {
  version?: string;
  /** ms since the epoch */
  at: number;
  isDefault: boolean;
}

export type DepsSystem = 'npm' | 'pypi' | 'cargo' | 'nuget' | 'maven';

export interface Releases {
  first: Date;
  /** the default version (what an install gets), or the newest if none is marked */
  latest: Date;
}

interface ProjectVersionsJson {
  versions?: { versionKey?: { system?: string; name?: string }; relationProvenance?: string }[];
}

// relations backed by a signature. UNVERIFIED_METADATA is just a package claiming the repo,
// and GO_ORIGIN is the module path itself, so neither proves anything.
const SIGNED = new Set(['SLSA_ATTESTATION', 'PYPI_PUBLISH_ATTESTATION']);

export interface ProjectInfo {
  /** the repo's website field, as its owner set it */
  homepage?: string;
  stars?: number;
}

export class DepsDev {
  constructor(private readonly http: HttpClient) {}

  /** a repo's homepage and stars, without spending the github api's rate limit */
  async project(r: RepoRef): Promise<ProjectInfo | undefined> {
    const j = await getJson<{ homepage?: string; starsCount?: number }>(this.http, `${BASE}/projects/${encodeURIComponent(`github.com/${repoSlug(r)}`)}`);
    if (!j) return undefined;
    return { ...(typeof j.homepage === 'string' && j.homepage && { homepage: j.homepage }), ...(typeof j.starsCount === 'number' && { stars: j.starsCount }) };
  }

  /** every version with a date, oldest first. 49KB for preact's 293 versions, so only fetched when needed */
  async versions(system: DepsSystem, name: string): Promise<DatedVersion[]> {
    const p = await getJson<PackageJson>(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}`);
    return (p?.versions ?? [])
      .flatMap((v) => {
        const at = Date.parse(v.publishedAt ?? '');
        return Number.isNaN(at) ? [] : [{ ...(v.versionKey?.version && { version: v.versionKey.version }), at, isDefault: !!v.isDefault }];
      })
      .sort((a, b) => a.at - b.at);
  }

  /** first and latest release */
  async releases(system: DepsSystem, name: string): Promise<Releases | undefined> {
    const dated = await this.versions(system, name);
    if (!dated.length) return undefined;
    const latest = dated.find((d) => d.isDefault)?.at ?? dated[dated.length - 1]!.at;
    return { first: new Date(dated[0]!.at), latest: new Date(latest) };
  }

  /** declared links for one version (deps.dev resolves maven's inherited parent poms for us) */
  async sourceLinks(system: DepsSystem, name: string, version: string): Promise<{ urls: string[]; publishedAt?: string } | undefined> {
    const v = await this.version(system, name, version);
    if (!v) return undefined;
    // SOURCE_REPO first, then anything else that might be a repo (homepage, issue tracker)
    const links = [...(v.links ?? [])].sort((a, b) => Number(b.label === 'SOURCE_REPO') - Number(a.label === 'SOURCE_REPO'));
    return { urls: links.flatMap((l) => (l.url ? [l.url] : [])), ...(v.publishedAt && { publishedAt: v.publishedAt }) };
  }

  /** same request as provenance(), so it's usually already cached */
  async publishedAt(system: DepsSystem, name: string, version: string): Promise<Date | undefined> {
    const t = Date.parse((await this.version(system, name, version))?.publishedAt ?? '');
    return Number.isNaN(t) ? undefined : new Date(t);
  }

  async provenance(system: 'npm' | 'pypi', name: string, version: string): Promise<Provenance[]> {
    const v = await this.version(system, name, version);
    if (!v) return [];
    const seen = new Set<string>();
    const out: Provenance[] = [];
    for (const a of [...(v.slsaProvenances ?? []), ...(v.attestations ?? [])]) {
      const repo = a.sourceRepository ? parseRepoUrl(a.sourceRepository) : undefined;
      const key = `${repo ? repoSlug(repo) : '?'}|${!!a.verified}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(repo ? { repo, verified: !!a.verified } : { verified: !!a.verified });
    }
    return out;
  }

  /** "npm:axios", "pypi:requests"... for packages with signed builds from this repo */
  async attestedPackages(repo: RepoRef): Promise<string[]> {
    const id = encodeURIComponent(`github.com/${repoSlug(repo)}`);
    const pv = await getJson<ProjectVersionsJson>(this.http, `${BASE}/projects/${id}:packageversions`);
    const names = new Set<string>();
    for (const v of pv?.versions ?? []) {
      const k = v.versionKey;
      if (v.relationProvenance && SIGNED.has(v.relationProvenance) && k?.system && k.name) names.add(`${k.system.toLowerCase()}:${k.name}`);
    }
    return [...names];
  }

  private version(system: DepsSystem, name: string, version: string): Promise<VersionJson | undefined> {
    return getJson<VersionJson>(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`);
  }

  /** star count without spending github api quota */
  async stars(repo: RepoRef): Promise<number | undefined> {
    const id = encodeURIComponent(`github.com/${repoSlug(repo)}`);
    return (await getJson<{ starsCount?: number }>(this.http, `${BASE}/projects/${id}`))?.starsCount;
  }
}
