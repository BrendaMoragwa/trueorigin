// "most downloaded" lists, used as the popularity floor for typo detection on registries that
// have no bulk downloads api. names outside the list aren't worth typosquatting anyway.

import { normalizePypi } from '../core/purl.js';
import type { Downloads, HttpClient } from '../core/types.js';
import { getJson } from './http.js';

export interface PopularIndex {
  period: Downloads['period'];
  /** normalized name -> downloads in `period` */
  counts: ReadonlyMap<string, number>;
}

// https://github.com/hugovk/top-pypi-packages, rebuilt monthly from PyPI's BigQuery data.
// moved from hugovk.github.io in 2026; the old host 301s here.
const TOP_PYPI = 'https://hugovk.dev/top-pypi-packages/top-pypi-packages.min.json';
const CRATES_PAGES = 5; // top 500 by recent downloads

export const normalizeCrate = (n: string) => n.toLowerCase().replace(/_/g, '-');

// the lists change slowly, but a long-running mcp server shouldn't keep one forever
const REFRESH_MS = 24 * 60 * 60 * 1000;

export class PopularLists {
  private readonly memo = new Map<string, { at: number; list: Promise<PopularIndex> }>();

  constructor(private readonly http: HttpClient) {}

  get(registry: 'pypi' | 'cargo'): Promise<PopularIndex> {
    const hit = this.memo.get(registry);
    if (hit && Date.now() - hit.at < REFRESH_MS) return hit.list;
    const list = registry === 'pypi' ? this.pypi() : this.cargo();
    this.memo.set(registry, { at: Date.now(), list });
    list.catch(() => this.memo.delete(registry)); // don't remember failures
    return list;
  }

  private async pypi(): Promise<PopularIndex> {
    const j = await getJson<{ rows?: { project?: unknown; download_count?: unknown }[] }>(this.http, TOP_PYPI);
    const counts = new Map<string, number>();
    for (const r of j?.rows ?? []) add(counts, typeof r.project === 'string' ? normalizePypi(r.project) : '', r.download_count);
    return { period: 'month', counts };
  }

  private async cargo(): Promise<PopularIndex> {
    const pages = await Promise.all(
      Array.from({ length: CRATES_PAGES }, (_, i) =>
        getJson<{ crates?: { name: string; recent_downloads?: number | null }[] }>(this.http, `https://crates.io/api/v1/crates?sort=downloads&per_page=100&page=${i + 1}`),
      ),
    );
    const counts = new Map<string, number>();
    for (const c of pages.flatMap((p) => p?.crates ?? [])) add(counts, typeof c.name === 'string' ? normalizeCrate(c.name) : '', c.recent_downloads);
    return { period: 'quarter', counts }; // crates.io "recent" = last 90 days
  }
}

// these names end up in "did you mean X?" output that people and agents read, and the lists are
// third-party data, so anything that isn't a plain package name is dropped
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
function add(counts: Map<string, number>, name: string, downloads: unknown) {
  if (SAFE_NAME.test(name) && typeof downloads === 'number' && downloads > 0) counts.set(name, downloads);
}
