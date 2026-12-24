// "most downloaded" lists, used as the popularity floor for typo detection on registries that
// have no bulk downloads api. names outside the list aren't worth typosquatting anyway.

import { normalizePypi } from '../core/purl.js';
import type { Downloads, HttpClient } from '../core/types.js';
import { getJson, HttpError } from './http.js';

export interface PopularIndex {
  period: Downloads['period'];
  /** normalized name -> downloads in `period` */
  counts: ReadonlyMap<string, number>;
  /** normalized -> registry spelling, for output (serde-json -> serde_json) */
  names: ReadonlyMap<string, string>;
}

// https://github.com/hugovk/top-pypi-packages, rebuilt monthly from PyPI's BigQuery data.
// moved from hugovk.github.io in 2026; the old host 301s here.
const TOP_PYPI = 'https://hugovk.dev/top-pypi-packages/top-pypi-packages.min.json';
const CRATES_PAGES = 5; // top 500 by recent downloads
// https://github.com/wooorm/npm-high-impact: the ~20k most downloaded npm packages, as a js array.
// npm has a bulk downloads api, so this is only needed for scopes (which that api doesn't take).
const TOP_NPM = 'https://raw.githubusercontent.com/wooorm/npm-high-impact/main/lib/top-download.js';

export const normalizeCrate = (n: string) => n.toLowerCase().replace(/_/g, '-');

// the lists change slowly, but a long-running mcp server shouldn't keep one forever
const REFRESH_MS = 24 * 60 * 60 * 1000;

export class PopularLists {
  private readonly memo = new Map<string, { at: number; list: Promise<unknown> }>();

  constructor(private readonly http: HttpClient) {}

  get(registry: 'pypi' | 'cargo'): Promise<PopularIndex> {
    return this.cached(registry, () => (registry === 'pypi' ? this.pypi() : this.cargo()));
  }

  /** scopes (without the @) of the most downloaded scoped packages */
  async npmScopes(): Promise<ReadonlySet<string>> {
    const { scopes, listed } = await this.npmTop();
    // none means the file changed shape. an empty set would silently turn the check off
    if (listed && !scopes.size) throw new HttpError('npm-high-impact list has no scopes (format changed?)');
    return scopes;
  }

  /** the most downloaded npm packages: unscoped names, and the scopes of scoped ones */
  npmTop(): Promise<{ names: ReadonlySet<string>; scopes: ReadonlySet<string>; listed: boolean }> {
    return this.cached('npm-top', async () => {
      const res = await this.http.get(TOP_NPM);
      // same as the other lists: no list, no hits
      if (res.status === 404) return { names: new Set<string>(), scopes: new Set<string>(), listed: false };
      if (res.status !== 200) throw new HttpError(`raw.githubusercontent.com returned ${res.status}`, res.status);
      const names = new Set<string>();
      const scopes = new Set<string>();
      for (const [, n] of res.body.matchAll(/["']((?:@[^"'/\s,]+\/)?[^"'/\s,]+)["']/g)) {
        const scope = /^@([^/]+)\//.exec(n!)?.[1];
        if (scope) SAFE_NAME.test(scope) && scopes.add(scope);
        else if (SAFE_NAME.test(n!)) names.add(n!);
      }
      return { names, scopes, listed: true };
    });
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.memo.get(key);
    if (hit && Date.now() - hit.at < REFRESH_MS) return hit.list as Promise<T>;
    const list = load();
    this.memo.set(key, { at: Date.now(), list });
    list.catch(() => this.memo.delete(key)); // don't remember failures
    return list;
  }

  private async pypi(): Promise<PopularIndex> {
    const j = await getJson<{ rows?: { project?: unknown; download_count?: unknown }[] }>(this.http, TOP_PYPI);
    const index = { period: 'month' as const, counts: new Map<string, number>(), names: new Map<string, string>() };
    for (const r of j?.rows ?? []) if (typeof r.project === 'string') add(index, normalizePypi(r.project), r.project, r.download_count);
    return index;
  }

  private async cargo(): Promise<PopularIndex> {
    const pages = await Promise.all(
      Array.from({ length: CRATES_PAGES }, (_, i) =>
        getJson<{ crates?: { name: string; recent_downloads?: number | null }[] }>(this.http, `https://crates.io/api/v1/crates?sort=downloads&per_page=100&page=${i + 1}`),
      ),
    );
    // crates.io "recent" = last 90 days
    const index = { period: 'quarter' as const, counts: new Map<string, number>(), names: new Map<string, string>() };
    for (const c of pages.flatMap((p) => p?.crates ?? [])) if (typeof c.name === 'string') add(index, normalizeCrate(c.name), c.name, c.recent_downloads);
    return index;
  }
}

// these names end up in "did you mean X?" output that people and agents read, and the lists are
// third-party data, so anything that isn't a plain package name is dropped
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
function add(index: { counts: Map<string, number>; names: Map<string, string> }, key: string, name: string, downloads: unknown) {
  if (!SAFE_NAME.test(key) || !SAFE_NAME.test(name.toLowerCase()) || typeof downloads !== 'number' || downloads <= 0) return;
  index.counts.set(key, downloads);
  index.names.set(key, name);
}
