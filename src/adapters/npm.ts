import { parseRepoUrl } from '../core/repo.js';
import { editDistance, typoCandidates } from '../core/similarity.js';
import type { Downloads, HttpClient, Lookalike, RepoRef } from '../core/types.js';
import { getJson } from './http.js';
import type { PackageStats, StatsSource } from './stats.js';

const REGISTRY = 'https://registry.npmjs.org';
const DOWNLOADS = 'https://api.npmjs.org/downloads/point/last-week';
export const BULK_LIMIT = 128; // max names per bulk downloads request

// to count as a lookalike, the other package has to be popular and way bigger than ours
export const LOOKALIKE_MIN_WEEKLY = 50_000;
export const LOOKALIKE_RATIO = 100;
// downloads can be botted to get under that ratio, so a package that's merely 10x smaller than its
// neighbour is a "near giant" case: the package's age decides (see PackageAdapter)
export const NEAR_GIANT_RATIO = 10;
// the biggest npm packages do a few hundred million a week, so nothing is even 10x bigger than a
// package past this. skips the typo lookup for the very top dependencies.
const SKIP_LOOKALIKE_ABOVE = 100_000_000;

export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const DIST_TAG = /^[a-z][\w.-]*$/i;

export interface NpmManifest {
  name: string;
  version: string;
  repository?: string | { url?: string; directory?: string };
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

/** most downloaded of `names` with at least `floor` weekly downloads (ties go to the closer name) */
export function mostPopular(names: readonly string[], counts: ReadonlyMap<string, number | undefined>, floor: number, near: string): Lookalike | undefined {
  let best: Lookalike | undefined;
  for (const n of names) {
    const d = counts.get(n);
    if (d === undefined || d < floor) continue;
    const top = best?.downloads.count ?? -1;
    if (d > top || (d === top && editDistance(near, n) < editDistance(near, best!.name))) best = { name: n, downloads: week(d) };
  }
  return best;
}

const week = (count: number): Downloads => ({ count, period: 'week' });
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

  /** when the name was first published. the full packument is big for popular packages (1.9MB for preact), so callers try deps.dev first */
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

// npm has a bulk downloads api, so the subject and all its typo candidates go in one request
export class NpmStats implements StatsSource {
  constructor(private readonly npm: NpmRegistry) {}

  async prefetch(names: readonly string[]): Promise<void> {
    await this.npm.weeklyDownloads(names);
  }

  async stats(name: string): Promise<PackageStats> {
    // TODO: typo candidates for scoped names (needs one request per name)
    if (name.startsWith('@')) return withDownloads((await this.npm.weeklyDownloads([name])).get(name));

    const known = this.npm.known(name);
    if (known !== undefined && known >= SKIP_LOOKALIKE_ABOVE) return withDownloads(known);

    const candidates = typoCandidates(name, BULK_LIMIT * 2 - 1);
    const counts = await this.npm.weeklyDownloads([name, ...candidates]);
    const weekly = counts.get(name) ?? 0;
    const lookalike = mostPopular(candidates, counts, Math.max(LOOKALIKE_MIN_WEEKLY, LOOKALIKE_RATIO * weekly), name);
    const nearGiant = lookalike ? undefined : mostPopular(candidates, counts, Math.max(LOOKALIKE_MIN_WEEKLY, NEAR_GIANT_RATIO * weekly), name);
    return { ...withDownloads(counts.get(name)), ...(lookalike && { lookalike }), ...(nearGiant && { nearGiant }) };
  }
}

const withDownloads = (weekly: number | undefined): PackageStats => (weekly === undefined ? {} : { downloads: week(weekly) });
