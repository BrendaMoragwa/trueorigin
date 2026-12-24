// popularity per registry: how much a package is used, and the popular package it might be
// imitating. npm and nuget can look names up in bulk; pypi and crates.io use top lists.

import { inPeriod, perWeek } from '../core/popularity.js';
import { normalizePypi } from '../core/purl.js';
import { editDistance, neighbours, typoCandidates } from '../core/similarity.js';
import type { Downloads, Lookalike } from '../core/types.js';
import type { Ecosystems } from './ecosystems.js';
import { normalizeCrate, type PopularLists } from './popular.js';

// to count as a lookalike, the other package has to be popular and way bigger than ours
export const LOOKALIKE_MIN_WEEKLY = 50_000;
export const LOOKALIKE_RATIO = 100;
// downloads can be botted to get under that ratio, so a package that's merely 10x smaller than its
// neighbour is a "near giant" case: the package's age decides (see PackageAdapter)
export const NEAR_GIANT_RATIO = 10;

export interface PackageStats {
  downloads?: Downloads;
  lookalike?: Lookalike;
  /** much bigger neighbour, but not 100x. only a lookalike if this package turns out to be new */
  nearGiant?: Lookalike;
}

export interface StatsSource {
  /** `known` = downloads the registry response already included */
  stats(name: string, known?: Downloads): Promise<PackageStats>;
  /** did the registry take this name down? */
  removed?(name: string): Promise<boolean>;
  /** warm up for a batch of names (e.g. a whole package.json) */
  prefetch?(names: readonly string[]): Promise<void>;
}

/** for registries that publish no download numbers (maven central) */
export const NO_STATS: StatsSource = { stats: async (_name, known) => (known ? { downloads: known } : {}) };

/** most downloaded of `names` with at least `floor` downloads (ties go to the closer name) */
export function mostPopular(names: readonly string[], counts: ReadonlyMap<string, number | undefined>, floor: number, near: string, period: Downloads['period'] = 'week'): Lookalike | undefined {
  let best: Lookalike | undefined;
  for (const n of names) {
    const d = counts.get(n);
    if (d === undefined || d < floor) continue;
    const top = best?.downloads.count ?? -1;
    if (d > top || (d === top && editDistance(near, n) < editDistance(near, best!.name))) best = { name: n, downloads: { count: d, period } };
  }
  return best;
}

/** the biggest neighbour counts as a look-alike at 100x our downloads, or as a near giant at 10x */
export function rankNeighbours(name: string, candidates: readonly string[], counts: ReadonlyMap<string, number | undefined>, period: Downloads['period'] = 'week'): PackageStats {
  const own = counts.get(name);
  const floor = inPeriod(LOOKALIKE_MIN_WEEKLY, period);
  const lookalike = mostPopular(candidates, counts, Math.max(floor, LOOKALIKE_RATIO * (own ?? 0)), name, period);
  const nearGiant = lookalike ? undefined : mostPopular(candidates, counts, Math.max(floor, NEAR_GIANT_RATIO * (own ?? 0)), name, period);
  return { ...(own !== undefined && { downloads: { count: own, period } }), ...(lookalike && { lookalike }), ...(nearGiant && { nearGiant }) };
}

export class TopListStats implements StatsSource {
  private readonly normalize: (n: string) => string;

  constructor(
    private readonly ecosystem: 'pypi' | 'cargo',
    private readonly popular: PopularLists,
    private readonly eco: Ecosystems,
  ) {
    this.normalize = ecosystem === 'pypi' ? normalizePypi : normalizeCrate;
  }

  async stats(name: string, known?: Downloads): Promise<PackageStats> {
    const top = await this.popular.get(this.ecosystem);
    const self = this.normalize(name);
    const listed = top.counts.get(self);
    // top list first (already cached), ecosyste.ms only for packages outside it
    const downloads = known ?? (listed ? { count: listed, period: top.period } : (await this.eco.package(this.ecosystem, name))?.downloads);

    const own = downloads ? perWeek(downloads) : 0;

    // biggest neighbour first; whether it counts depends on how much bigger it is
    let best: Lookalike | undefined;
    for (const c of neighbours(self, top.counts, typoCandidates(self).map(this.normalize))) {
      const count = top.counts.get(c)!;
      if (!best || count > best.downloads.count) best = { name: top.names.get(c) ?? c, downloads: { count, period: top.period } };
    }
    const ratio = best ? perWeek(best.downloads) / Math.max(own, 1) : 0;
    return {
      ...(downloads && { downloads }),
      ...(best && ratio >= LOOKALIKE_RATIO && { lookalike: best }),
      ...(best && ratio >= NEAR_GIANT_RATIO && ratio < LOOKALIKE_RATIO && { nearGiant: best }),
    };
  }

  async removed(name: string): Promise<boolean> {
    return (await this.eco.package(this.ecosystem, name))?.removed ?? false;
  }
}
