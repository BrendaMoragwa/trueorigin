// nuget.org. versions and the nuspec come from the flat container (small static files), downloads
// and prefix reservation from search, dates from the registration index.
// https://learn.microsoft.com/en-us/nuget/api/overview

import { basename } from 'node:path';
import { typoCandidates } from '../core/similarity.js';
import type { Downloads, HttpClient, RepoRef } from '../core/types.js';
import { getJson, HttpError } from './http.js';
import { earliest, homepagesFrom, onlyValid, ownerNames, reposFrom, type Registry, type RegistryPackage } from './registries.js';
import { rankNeighbours, type PackageStats, type StatsSource } from './stats.js';

const FLAT = 'https://api.nuget.org/v3-flatcontainer';
const REGISTRATION = 'https://api.nuget.org/v3/registration5-gz-semver2';
const SEARCH = 'https://azuresearch-usnc.nuget.org/query';
// search takes several packageid: terms at once. 50 keeps the url well under any limit.
const SEARCH_BATCH = 50;
const MAX_CANDIDATES = 100;
// unlisted versions report a 1900 publish date
const NUGET_LAUNCH = Date.UTC(2010, 0, 1);

interface SearchHit {
  id: string;
  totalDownloads?: number;
  /** id prefix reserved for this owner */
  verified?: boolean;
  owners?: string[] | string;
}

interface RegistrationPage {
  '@id'?: string;
  items?: { catalogEntry?: { published?: string } }[];
}

const enc = encodeURIComponent;

export class NuGetApi {
  constructor(private readonly http: HttpClient) {}

  /** every version, normalized and lowercase, oldest first */
  async versions(id: string): Promise<string[] | undefined> {
    return (await getJson<{ versions?: string[] }>(this.http, `${FLAT}/${enc(id.toLowerCase())}/index.json`))?.versions;
  }

  async nuspec(id: string, version: string): Promise<string | undefined> {
    const lower = id.toLowerCase();
    const res = await this.http.get(`${FLAT}/${enc(lower)}/${enc(version.toLowerCase())}/${enc(lower)}.nuspec`);
    if (res.status === 404) return undefined;
    // anything else would read as "no source repo declared", which is a claim, not a failure
    if (res.status !== 200) throw new HttpError(`api.nuget.org returned ${res.status}`, res.status);
    return res.body;
  }

  /** lowercase id -> hit, for the ids that exist (and are listed) */
  async search(ids: readonly string[]): Promise<Map<string, SearchHit>> {
    const out = new Map<string, SearchHit>();
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += SEARCH_BATCH) batches.push(ids.slice(i, i + SEARCH_BATCH));
    await Promise.all(
      batches.map(async (batch) => {
        const q = enc(batch.map((id) => `packageid:${id}`).join(' '));
        const res = await getJson<{ data?: SearchHit[] }>(this.http, `${SEARCH}?q=${q}&take=${batch.length}&prerelease=true&semVerLevel=2.0.0`);
        for (const hit of res?.data ?? []) if (typeof hit.id === 'string') out.set(hit.id.toLowerCase(), hit);
      }),
    );
    return out;
  }

  /** first listed release. big packages page their registration, so this may cost a second request */
  async created(id: string): Promise<Date | undefined> {
    const reg = await getJson<{ items?: RegistrationPage[] }>(this.http, `${REGISTRATION}/${enc(id.toLowerCase())}/index.json`);
    const page = reg?.items?.[0];
    const items = page?.items ?? (page?.['@id'] ? (await getJson<RegistrationPage>(this.http, page['@id']))?.items : undefined);
    const first = earliest((items ?? []).map((i) => i.catalogEntry?.published).filter((d) => d && Date.parse(d) > NUGET_LAUNCH));
    return first ? new Date(first) : undefined;
  }
}

const tag = (xml: string, name: string) => new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`).exec(xml)?.[1];

export class NuGetSource implements Registry {
  readonly id = 'nuget' as const;
  readonly nestedManifest = false;
  readonly languages = ['c#', 'f#', 'visual basic .net'];
  constructor(private readonly api: NuGetApi) {}

  // no package file at a repo's root, the project file is usually in src/<Name>/
  manifestPaths = (name: string) => [`${name}.csproj`, `src/${name}/${name}.csproj`, `Src/${name}/${name}.csproj`, `${name}/${name}.csproj`];
  // PackageId if it's set, otherwise the project's own name (what `dotnet pack` uses)
  claimedName = (text: string, path?: string) => {
    if (/<IsPackable>\s*false\s*</i.test(text)) return undefined;
    const valid = onlyValid('nuget');
    return valid(tag(text, 'PackageId')) ?? valid(tag(text, 'AssemblyName')) ?? valid(path && basename(path).replace(/\.(?:cs|fs|vb)proj$/i, ''));
  };
  same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  guess = (r: RepoRef) => r.repo;

  async lookup(name: string, version?: string): Promise<RegistryPackage | undefined> {
    if (!onlyValid('nuget')(name)) return undefined;
    // search is a separate service from the package files. if it's down, only downloads and owners
    // go missing, and NuGetStats failing on the same outage turns the answer into "can't confirm".
    const [versions, hits] = await Promise.all([this.api.versions(name), this.api.search([name]).catch(() => new Map<string, SearchHit>())]);
    if (!versions?.length) return undefined;
    const hit = hits.get(name.toLowerCase());

    const found = version && versions.find((v) => v === version.toLowerCase());
    const resolved = found || (versions.filter((v) => !v.includes('-')).at(-1) ?? versions.at(-1)!);
    const nuspec = await this.api.nuspec(name, resolved);
    const repo = nuspec && /<repository\b[^>]*\burl="([^"]+)"/.exec(nuspec)?.[1];
    const downloads: Downloads | undefined = hit?.totalDownloads ? { count: hit.totalDownloads, period: 'total' } : undefined;
    const owners = ownerNames(typeof hit?.owners === 'string' ? [hit.owners] : (hit?.owners ?? []));
    return {
      ...(owners.length && { owners }),
      name: hit?.id ?? (nuspec && tag(nuspec, 'id')) ?? name,
      version: resolved,
      ...(version && !found && { versionMissing: true }),
      ...(downloads && { downloads }),
      repos: reposFrom([repo, nuspec && tag(nuspec, 'projectUrl')]),
      ...homepagesFrom([nuspec && tag(nuspec, 'projectUrl')]),
      ...(hit?.verified && { ownerVerified: true }),
    };
  }

  created(name: string): Promise<Date | undefined> {
    return this.api.created(name);
  }
}

// one search request covers the name and all its typo candidates. nuget only reports all-time totals.
export class NuGetStats implements StatsSource {
  constructor(private readonly api: NuGetApi) {}

  async stats(name: string, known?: Downloads): Promise<PackageStats> {
    const self = name.toLowerCase();
    const candidates = typoCandidates(self, MAX_CANDIDATES);
    const hits = await this.api.search(candidates);
    const counts = new Map<string, number | undefined>(candidates.map((c) => [c, hits.get(c)?.totalDownloads]));
    counts.set(self, known?.count);
    const stats = rankNeighbours(self, candidates, counts, 'total');
    // report the real casing (Newtonsoft.Json, not newtonsoft.json) in "did you mean"
    const cased = (l: PackageStats['lookalike']) => l && { ...l, name: hits.get(l.name)?.id ?? l.name };
    return { ...stats, ...(stats.lookalike && { lookalike: cased(stats.lookalike)! }), ...(stats.nearGiant && { nearGiant: cased(stats.nearGiant)! }) };
  }
}
