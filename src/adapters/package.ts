import { isQuiet } from '../core/popularity.js';
import { sameRepo } from '../core/repo.js';
import type { Backlink, Lookalike, PackageEcosystem, PackageFacts, RepoRef, SourceAdapter, Subject } from '../core/types.js';
import type { DepsDev } from './depsdev.js';
import type { GitHubApi } from './github.js';
import type { Registry } from './registries.js';
import { softly } from './soft.js';
import type { PackageStats, StatsSource } from './stats.js';

// typosquats are usually new, so a package next to a much bigger one needs some history to pass
const YOUNG_DAYS = 180;
const DAY = 86_400_000;
// compared with ===, so a failed stats lookup can't be mistaken for "no lookalike"
const STATS_FAILED: PackageStats = {};

// one adapter for every package registry. the registry-specific parts live in Registry
// (lookups, manifest parsing) and StatsSource (popularity, typo neighbours).
export class PackageAdapter implements SourceAdapter<PackageFacts> {
  constructor(
    readonly ecosystem: PackageEcosystem,
    private readonly registry: Registry,
    private readonly stats: StatsSource,
    private readonly gh: GitHubApi,
    private readonly deps: DepsDev,
  ) {}

  async prefetch(subjects: readonly Subject[]): Promise<void> {
    await this.stats.prefetch?.(subjects.map((s) => s.name));
  }

  async collect(subject: Subject): Promise<PackageFacts> {
    const errors: string[] = [];
    const soft = softly(errors);
    const base = {
      kind: 'package' as const,
      registry: this.ecosystem,
      manifest: this.registry.manifest ?? 'manifest',
      provenance: [],
      backlink: NONE,
      errors,
    };

    const pkg = await this.registry.lookup(subject.name, subject.version); // let registry errors throw
    if (!pkg) {
      // was it taken down? and what did they probably mean?
      const [st, removed] = await Promise.all([
        soft(this.stats.stats(subject.name), 'look-alike check', {} as PackageStats),
        this.stats.removed ? soft(this.stats.removed(subject.name), 'removal lookup', false) : false,
      ]);
      return { ...base, exists: false, ...(removed && { removed: true }), ...(st.lookalike && { lookalike: st.lookalike }) };
    }

    const repo = pkg.repos[0];
    const system = this.registry.provenanceSystem;
    const [st, provenance, backlink] = await Promise.all([
      soft(this.stats.stats(pkg.name, pkg.downloads), 'download stats', STATS_FAILED),
      system && pkg.version ? soft(this.deps.provenance(system, pkg.name, pkg.version), 'provenance lookup', []) : [],
      repo && !pkg.securityHolder ? soft(this.backlink(pkg.name, repo), 'source repo lookup', inconclusive('Could not read the source repo')) : NONE,
    ]);
    // one age lookup, shared by the near-giant rule and the brand-new rule. null = it failed.
    let age: Promise<Date | undefined | null> | undefined;
    const firstRelease = () => (age ??= this.registry.created ? soft(this.registry.created(pkg.name), 'package age lookup', null) : Promise.resolve(undefined));

    const neighbour = await this.judgeNeighbour(st, firstRelease);
    const lookalikeUnchecked = st === STATS_FAILED || neighbour.unchecked;
    // popular packages skip this, so most dependency lists cost nothing extra
    const quiet = st !== STATS_FAILED && isQuiet(st.downloads) && !pkg.securityHolder && !pkg.versionMissing && !pkg.staging;
    const first = quiet ? await firstRelease() : undefined;

    return {
      ...base,
      exists: true,
      ...(pkg.version && { version: pkg.version }),
      ...(pkg.versionMissing && subject.version && { missingVersion: subject.version }),
      ...(pkg.deprecated && { deprecated: true }),
      ...(st.downloads && { downloads: st.downloads }),
      ...(repo && { declaredRepo: repo }),
      ...(!repo && pkg.rawRepo && { declaredRepoRaw: pkg.rawRepo }),
      provenance,
      ...(pkg.attested && { provenanceClaimed: true }),
      backlink,
      ...(neighbour.lookalike && { lookalike: neighbour.lookalike }),
      ...(lookalikeUnchecked && { lookalikeUnchecked: true }),
      ...(first && { firstPublished: first.toISOString(), ageDays: daysSince(first) }),
      ...(first === null && { ageUnchecked: true }),
      ...(pkg.securityHolder && { securityHolder: true }),
      ...(pkg.staging && { staging: true }),
    };
  }

  // downloads can be botted past the 100x rule, age can't, so a near giant comes down to age.
  // if the age lookup fails the result is "unchecked", never clean.
  private async judgeNeighbour(st: PackageStats, firstRelease: () => Promise<Date | undefined | null>): Promise<{ lookalike?: Lookalike; unchecked: boolean }> {
    if (st.lookalike || !st.nearGiant) return { ...(st.lookalike && { lookalike: st.lookalike }), unchecked: false };
    // no date at all is treated like a failed lookup: "new" can't be ruled out
    const first = await firstRelease();
    if (!first) return { unchecked: true };
    const ageDays = daysSince(first);
    return ageDays < YOUNG_DAYS ? { lookalike: { ...st.nearGiant, subjectAgeDays: ageDays }, unchecked: false } : { unchecked: false };
  }

  // the publisher can put any repo in its metadata, but only the repo owner controls what's in the repo
  private async backlink(name: string, repo: RepoRef): Promise<Backlink> {
    const file = this.registry.manifest;
    if (!file) return NONE;
    const paths = this.registry.nestedManifest && !repo.path ? [file, `${name}/${file}`] : [file];

    let read = false;
    let claimed: string | undefined;
    for (const path of paths) {
      const text = await this.gh.rawText(repo, path);
      if (text === undefined) continue;
      read = true;
      claimed = this.registry.claimedName(text);
      if (claimed) break;
    }
    if (!read) return inconclusive(`No ${file} at the ${repo.path ? 'declared directory' : 'repo root'}`);
    if (!claimed) return inconclusive(`Source ${file} has no package name (often a monorepo root)`);
    if (this.registry.same(claimed, name)) return { status: 'match' };

    // if the registry agrees the repo belongs to that other package, this one is borrowing its identity
    const other = await this.registry.lookup(claimed);
    return { status: 'mismatch', claimedName: claimed, confirmed: !!other?.repos.some((r) => sameRepo(r, repo)) };
  }
}

const daysSince = (d: Date) => Math.max(0, Math.floor((Date.now() - d.getTime()) / DAY));
const NONE: Backlink = { status: 'none' };
const inconclusive = (reason: string): Backlink => ({ status: 'inconclusive', reason });
