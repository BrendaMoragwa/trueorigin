import { parseRepoUrl } from '../core/repo.js';
import { neighbours, typoCandidates } from '../core/similarity.js';
import type { HttpClient, RepoRef } from '../core/types.js';
import { getJson } from './http.js';
import type { PopularLists } from './popular.js';
import { NEAR_GIANT_RATIO, rankNeighbours, type PackageStats, type StatsSource } from './stats.js';

const REGISTRY = 'https://registry.npmjs.org';
const DOWNLOADS = 'https://api.npmjs.org/downloads/point/last-week';
export const BULK_LIMIT = 128; // max names per bulk downloads request

// the biggest npm packages do a few hundred million a week, so nothing is even 10x bigger than a
// package past this. skips the typo lookup for the very top dependencies.
const SKIP_LOOKALIKE_ABOVE = 100_000_000;
// npm-high-impact runs down to about 200k a week, so it has every package above this
const TOP_LIST_FLOOR = 250_000;

export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const DIST_TAG = /^[a-z][\w.-]*$/i;

export interface NpmManifest {
  name: string;
  version: string;
  repository?: string | { url?: string; directory?: string };
  homepage?: string;
  deprecated?: unknown;
  dist?: { attestations?: unknown };
}

export function declaredRepo(m: NpmManifest): { ref?: RepoRef; raw?: string } {
  const r = m.repository;
  const url = typeof r === 'string' ? r : r?.url;
  if (!url) return {};
  const ref = parseRepoUrl(url, typeof r === 'object' ? r.directory : undefined);
  return ref ? { ref } : { raw: url };
}

const encodeName = (name: string) => name.replace('/', '%2F');

// the mcp server is long-lived, so the memo needs bounds: entries go stale, and it can't grow forever
const SEEN_TTL_MS = 10 * 60 * 1000;
const SEEN_MAX = 20_000;

export class NpmRegistry {
  // downloads seen recently, so a batch prefetch can short-circuit later lookups
  private readonly seen = new Map<string, { d: number | undefined; at: number }>();

  constructor(private readonly http: HttpClient) {}

  /** exact version or dist-tag. the registry can't resolve ranges, so those fall back to latest. */
  async manifest(name: string, version?: string): Promise<NpmManifest | undefined> {
    const tag = version && (EXACT_VERSION.test(version) || DIST_TAG.test(version)) ? version : 'latest';
    const m = await getJson<NpmManifest>(this.http, `${REGISTRY}/${encodeName(name)}/${encodeURIComponent(tag)}`);
    if (m || tag === 'latest') return m;
    return getJson<NpmManifest>(this.http, `${REGISTRY}/${encodeName(name)}/latest`);
  }

  /** accounts with publish access, from the registry's own records. tiny (under 100 bytes) */
  async collaborators(name: string): Promise<string[] | undefined> {
    const j = await getJson<Record<string, unknown>>(this.http, `${REGISTRY}/-/package/${encodeName(name)}/collaborators`);
    return j && Object.keys(j);
  }

  /** first publish date. needs the full packument (1.9MB for preact), see NpmSource.created */
  async created(name: string): Promise<Date | undefined> {
    const p = await getJson<{ time?: { created?: string } }>(this.http, `${REGISTRY}/${encodeName(name)}`);
    const t = Date.parse(p?.time?.created ?? '');
    return Number.isNaN(t) ? undefined : new Date(t);
  }

  /** last-week downloads. packages that don't exist map to undefined. */
  async weeklyDownloads(names: readonly string[]): Promise<Map<string, number | undefined>> {
    const out = new Map<string, number | undefined>();
    const todo: string[] = [];
    for (const n of new Set(names)) {
      const hit = this.fresh(n);
      if (hit) out.set(n, hit.d);
      else todo.push(n);
    }
    const unscoped = todo.filter((n) => !n.startsWith('@'));
    const scoped = todo.filter((n) => n.startsWith('@'));

    const chunks: string[][] = [];
    for (let i = 0; i < unscoped.length; i += BULK_LIMIT) chunks.push(unscoped.slice(i, i + BULK_LIMIT));

    if (this.seen.size + todo.length > SEEN_MAX) this.seen.clear(); // crude, but it's only a speed-up
    const now = Date.now();
    const record = (n: string, d: number | undefined) => {
      this.seen.set(n, { d, at: now });
      out.set(n, d);
    };
    await Promise.all([
      ...chunks.map(async (chunk) => {
        // with a single name the api returns a plain object instead of a map
        if (chunk.length === 1) return void record(chunk[0]!, await this.point(chunk[0]!));
        const res = await getJson<Record<string, { downloads?: number } | null>>(this.http, `${DOWNLOADS}/${chunk.join(',')}`);
        for (const n of chunk) record(n, res?.[n]?.downloads);
      }),
      // bulk doesn't support scoped names
      ...scoped.map(async (n) => void record(n, await this.point(n))),
    ]);
    return out;
  }

  /** downloads fetched recently, without a request. undefined = unknown or not on npm. */
  known(name: string): number | undefined {
    return this.fresh(name)?.d;
  }

  private fresh(name: string) {
    const hit = this.seen.get(name);
    return hit && Date.now() - hit.at < SEEN_TTL_MS ? hit : undefined;
  }

  private async point(name: string): Promise<number | undefined> {
    return (await getJson<{ downloads?: number }>(this.http, `${DOWNLOADS}/${name}`))?.downloads;
  }
}

// scoped names aren't in the bulk api, so each look-alike scope costs a request. a handful is plenty.
const MAX_SCOPE_ALTS = 4;

// npm has a bulk downloads api, so the subject and all its typo candidates go in one request
export class NpmStats implements StatsSource {
  constructor(
    private readonly npm: NpmRegistry,
    private readonly popular: PopularLists,
  ) {}

  async prefetch(names: readonly string[]): Promise<void> {
    await this.npm.weeklyDownloads(names);
  }

  async stats(name: string): Promise<PackageStats> {
    if (name.startsWith('@')) return this.scoped(name);

    const known = this.npm.known(name);
    if (known !== undefined && known >= SKIP_LOOKALIKE_ABOVE) return { downloads: { count: known, period: 'week' } };

    const candidates = await this.candidates(name, known);
    return rankNeighbours(name, candidates, await this.npm.weeklyDownloads([name, ...candidates]));
  }

  // past the list floor, any look-alike (10x our downloads) is on the list. quiet packages ask about all
  private async candidates(name: string, downloads: number | undefined): Promise<string[]> {
    const all = typoCandidates(name, BULK_LIMIT * 2 - 1);
    if (downloads === undefined || downloads * NEAR_GIANT_RATIO < TOP_LIST_FLOOR) return all;
    const top = await this.popular.npmTop().catch(() => undefined);
    // empty list: fall back to asking, never to "no look-alikes"
    return top?.names.size ? neighbours(name, top.names, all) : all;
  }

  // only a scope's owner can publish in it, so nobody else can ship @types/nodee. what they can
  // do is grab a scope that looks like it: @angullar/core, @types-official/node.
  private async scoped(name: string): Promise<PackageStats> {
    const slash = name.indexOf('/');
    const scope = name.slice(1, slash);
    const popular = await this.popular.npmScopes();
    const alts = popular.has(scope) ? [] : neighbours(scope, popular).slice(0, MAX_SCOPE_ALTS).map((s) => `@${s}${name.slice(slash)}`);
    return rankNeighbours(name, alts, await this.npm.weeklyDownloads([name, ...alts]));
  }
}
