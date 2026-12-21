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

interface VersionJson {
  slsaProvenances?: AttestationJson[];
  attestations?: AttestationJson[];
}

interface ProjectVersionsJson {
  versions?: { versionKey?: { system?: string; name?: string }; relationProvenance?: string }[];
}

// relations backed by a signature. UNVERIFIED_METADATA is just a package claiming the repo,
// and GO_ORIGIN is the module path itself, so neither proves anything.
const SIGNED = new Set(['SLSA_ATTESTATION', 'PYPI_PUBLISH_ATTESTATION']);

export class DepsDev {
  constructor(private readonly http: HttpClient) {}

  /** when the first version came out. 49KB for preact's 293 versions, so only fetched when needed */
  async firstPublished(system: 'npm' | 'pypi' | 'cargo', name: string): Promise<Date | undefined> {
    const p = await getJson<{ versions?: { publishedAt?: string }[] }>(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}`);
    const times = (p?.versions ?? []).map((v) => Date.parse(v.publishedAt ?? '')).filter((t) => !Number.isNaN(t));
    return times.length ? new Date(Math.min(...times)) : undefined;
  }

  async provenance(system: 'npm' | 'pypi', name: string, version: string): Promise<Provenance[]> {
    const v = await getJson<VersionJson>(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`);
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

  /** star count without spending github api quota */
  async stars(repo: RepoRef): Promise<number | undefined> {
    const id = encodeURIComponent(`github.com/${repoSlug(repo)}`);
    return (await getJson<{ starsCount?: number }>(this.http, `${BASE}/projects/${id}`))?.starsCount;
  }
}
