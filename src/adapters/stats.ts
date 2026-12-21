// popularity per registry: how much a package is used, and the popular package it might be
// imitating. npm has a bulk api (see NpmStats); pypi and crates.io get it from top lists.

import { perWeek } from '../core/popularity.js';
import { normalizePypi } from '../core/purl.js';
import { editDistance, MIN_EDIT_LENGTH, typoCandidates } from '../core/similarity.js';
import type { Downloads, Lookalike } from '../core/types.js';
import type { Ecosystems } from './ecosystems.js';
import { LOOKALIKE_RATIO, NEAR_GIANT_RATIO } from './npm.js';
import { normalizeCrate, type PopularLists } from './popular.js';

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

    // the list is local, so instead of guessing typos we can compare against every popular name:
    // catches any one-letter slip (requets), not just the patterns typoCandidates generates
    const oneEdit = self.length >= MIN_EDIT_LENGTH ? [...top.counts.keys()].filter((n) => Math.abs(n.length - self.length) <= 1 && editDistance(self, n, 1) <= 1) : [];
    const own = downloads ? perWeek(downloads) : 0;

    // biggest neighbour first; whether it counts depends on how much bigger it is
    let best: Lookalike | undefined;
    for (const c of new Set([...typoCandidates(self).map(this.normalize), ...oneEdit])) {
      const count = top.counts.get(c);
      if (count && c !== self && (!best || count > best.downloads.count)) best = { name: c, downloads: { count, period: top.period } };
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
