// popularity per registry: how much a package is used, and the popular package it might be
// imitating. npm and nuget can look names up in bulk; pypi and crates.io use top lists.
import { inPeriod, perWeek } from '../core/popularity.js';
import { normalizePypi } from '../core/purl.js';
import { editDistance, neighbours, typoCandidates } from '../core/similarity.js';
import { normalizeCrate } from './popular.js';
// to count as a lookalike, the other package has to be popular and way bigger than ours
export const LOOKALIKE_MIN_WEEKLY = 50_000;
export const LOOKALIKE_RATIO = 100;
// downloads can be botted to get under that ratio, so a package that's merely 10x smaller than its
// neighbour is a "near giant" case: the package's age decides (see PackageAdapter)
export const NEAR_GIANT_RATIO = 10;
/** for registries that publish no download numbers (maven central) */
export const NO_STATS = { stats: async (_name, known) => (known ? { downloads: known } : {}) };
/** most downloaded of `names` with at least `floor` downloads (ties go to the closer name) */
export function mostPopular(names, counts, floor, near, period = 'week') {
    let best;
    for (const n of names) {
        const d = counts.get(n);
        if (d === undefined || d < floor)
            continue;
        const top = best?.downloads.count ?? -1;
        if (d > top || (d === top && editDistance(near, n) < editDistance(near, best.name)))
            best = { name: n, downloads: { count: d, period } };
    }
    return best;
}
/** the biggest neighbour counts as a look-alike at 100x our downloads, or as a near giant at 10x */
export function rankNeighbours(name, candidates, counts, period = 'week') {
    const own = counts.get(name);
    const floor = inPeriod(LOOKALIKE_MIN_WEEKLY, period);
    const lookalike = mostPopular(candidates, counts, Math.max(floor, LOOKALIKE_RATIO * (own ?? 0)), name, period);
    const nearGiant = lookalike ? undefined : mostPopular(candidates, counts, Math.max(floor, NEAR_GIANT_RATIO * (own ?? 0)), name, period);
    return { ...(own !== undefined && { downloads: { count: own, period } }), ...(lookalike && { lookalike }), ...(nearGiant && { nearGiant }) };
}
export class TopListStats {
    ecosystem;
    popular;
    eco;
    normalize;
    constructor(ecosystem, popular, eco) {
        this.ecosystem = ecosystem;
        this.popular = popular;
        this.eco = eco;
        this.normalize = ecosystem === 'pypi' ? normalizePypi : normalizeCrate;
    }
    async stats(name, known) {
        const top = await this.popular.get(this.ecosystem);
        const self = this.normalize(name);
        const listed = top.counts.get(self);
        // top list first (already cached), ecosyste.ms only for packages outside it
        const downloads = known ?? (listed ? { count: listed, period: top.period } : (await this.eco.package(this.ecosystem, name))?.downloads);
        const own = downloads ? perWeek(downloads) : 0;
        // biggest neighbour first; whether it counts depends on how much bigger it is
        let best;
        for (const c of neighbours(self, top.counts, typoCandidates(self).map(this.normalize))) {
            const count = top.counts.get(c);
            if (!best || count > best.downloads.count)
                best = { name: top.names.get(c) ?? c, downloads: { count, period: top.period } };
        }
        const ratio = best ? perWeek(best.downloads) / Math.max(own, 1) : 0;
        return {
            ...(downloads && { downloads }),
            ...(best && ratio >= LOOKALIKE_RATIO && { lookalike: best }),
            ...(best && ratio >= NEAR_GIANT_RATIO && ratio < LOOKALIKE_RATIO && { nearGiant: best }),
        };
    }
    async removed(name) {
        return (await this.eco.package(this.ecosystem, name))?.removed ?? false;
    }
}
