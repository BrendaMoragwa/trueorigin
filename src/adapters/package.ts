import { RECENT_DAYS } from '../core/package-rules.js';
import { isQuiet } from '../core/popularity.js';
import { sameRepo } from '../core/repo.js';
import type { Backlink, Lookalike, PackageEcosystem, PackageFacts, Provenance, RepoRef, SourceAdapter, Subject } from '../core/types.js';
import type { DatedVersion, DepsDev } from './depsdev.js';
import type { GitHubApi } from './github.js';
import type { Registry, RegistryPackage } from './registries.js';
import { softly } from './soft.js';
import type { PackageStats, StatsSource } from './stats.js';

// typosquats are usually new, so a package next to a much bigger one needs some history to pass
const YOUNG_DAYS = 180;
const DAY = 86_400_000;
// how many settled versions say what a project's habit is, when asking whether it signs its builds
const SETTLED_VERSIONS = 3;
// 2.0.0-rc.1 on npm; 2.0.0rc1, 2.0.0a1 and 2.0.0.dev3 on pypi
const isPrerelease = (version: string) => /-|\d(?:a|b|rc)\d|\.dev\d/i.test(version);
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
      manifest: this.registry.manifest ?? 'project file',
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
      repo && !pkg.securityHolder ? soft(this.backlink(pkg, repo), 'source repo lookup', inconclusive('Could not read the source repo')) : NONE,
    ]);
    // one age lookup, shared by the near-giant rule and the brand-new rule. null = it failed.
    let age: Promise<Date | undefined | null> | undefined;
    const firstRelease = () => (age ??= this.registry.created ? soft(this.registry.created(pkg.name), 'package age lookup', null) : Promise.resolve(undefined));

    const neighbour = await this.judgeNeighbour(st, firstRelease);
    const lookalike = neighbour.lookalike && (await this.successor(pkg.name, neighbour.lookalike, firstRelease, soft));
    const lookalikeUnchecked = st === STATS_FAILED || neighbour.unchecked;
    // popular packages skip this, so most dependency lists cost nothing extra
    const quiet = st !== STATS_FAILED && isQuiet(st.downloads) && !pkg.securityHolder && !pkg.versionMissing && !pkg.staging;
    const [first, signed] = await Promise.all([quiet ? firstRelease() : undefined, repo ? this.followRenames(repo, provenance, soft) : provenance]);

    // when this version came out: the registry says for some, deps.dev for the rest (for npm and pypi
    // that's the provenance request again, so it's already in hand)
    const version = pkg.versionMissing ? undefined : pkg.version;
    const releasedAt = pkg.released ?? (version ? (await soft(this.deps.publishedAt(this.ecosystem, pkg.name, version), 'release date lookup', undefined))?.toISOString() : undefined);
    // the version list, fetched at most once and only for a version that is new or has no date
    let listed: Promise<DatedVersion[]> | undefined;
    const history = () => (listed ??= soft(this.deps.versions(this.ecosystem, pkg.name), 'version history lookup', []));
    // deps.dev lists a version some minutes after the registry has it (about 25 when measured). no date,
    // for a package it knows and a version it doesn't, means the version is that new: the very window
    // a stolen login gets used in
    const unindexed = !!system && !!version && !releasedAt && (await history()).some((d) => d.version) && !(await history()).some((d) => d.version === version);
    const releaseAgeDays = releasedAt ? daysSince(new Date(releasedAt)) : unindexed ? 0 : undefined;
    // a version days old with no signed build, from a project whose settled versions had one: how a
    // stolen login publishes. only looked up while the version is that new, so a scan of old pins
    // costs nothing extra
    const unsigned = !pkg.attested && !(signed ?? provenance).some((p) => p.verified);
    const lastSigned = system && version && unsigned && releaseAgeDays !== undefined && releaseAgeDays <= RECENT_DAYS ? await soft(this.lastSigned(system, pkg.name, version, await history()), 'provenance history lookup', undefined) : undefined;

    return {
      ...base,
      exists: true,
      ...(pkg.version && { version: pkg.version }),
      ...(pkg.versionMissing && subject.version && { missingVersion: subject.version }),
      ...(pkg.deprecated && { deprecated: true }),
      ...(st.downloads && { downloads: st.downloads }),
      ...(repo && { declaredRepo: repo }),
      ...(!repo && pkg.rawRepo && { declaredRepoRaw: pkg.rawRepo }),
      provenance: signed ?? provenance,
      ...(signed === null && { provenanceUnresolved: true }),
      ...(pkg.attested && { provenanceClaimed: true }),
      backlink,
      ...(lookalike && { lookalike }),
      ...(lookalikeUnchecked && { lookalikeUnchecked: true }),
      ...(first && { firstPublished: first.toISOString(), ageDays: daysSince(first) }),
      ...(first === null && { ageUnchecked: true }),
      ...(releaseAgeDays !== undefined && { ...(releasedAt && { releasedAt }), releaseAgeDays }),
      ...(unindexed && { releaseUnindexed: true }),
      ...(lastSigned && { publishBreak: { lastSigned } }),
      ...(pkg.securityHolder && { securityHolder: true }),
      ...(pkg.ownerVerified && { ownerVerified: true }),
      ...(pkg.staging && { staging: true }),
    };
  }

  // a renamed or transferred repo keeps redirecting: dulwich/dulwich is jelmer/dulwich. when the signed
  // build names another repo, ask github where both point now (rare, so the api quota is fine).
  // null = github couldn't be asked, so the disagreement can't be called either way.
  private async followRenames(declared: RepoRef, provenance: Provenance[], soft: ReturnType<typeof softly>): Promise<Provenance[] | null> {
    const others = provenance.filter((p) => p.verified && p.repo && !sameRepo(p.repo, declared) && p.repo.owner !== declared.owner);
    if (!others.length) return provenance;
    const canon = (r: RepoRef) => this.gh.canonical(r).then((c) => c ?? r);
    const resolved = await soft(Promise.all([canon(declared), ...others.map((p) => canon(p.repo!))]), 'repo rename lookup', null);
    if (!resolved) return null;
    const [home, ...moved] = resolved;
    // the build's repo is the declared one under its current name: record it under the declared name
    return provenance.map((p) => {
      const i = others.indexOf(p);
      return i >= 0 && sameRepo(moved[i], home) ? { ...p, repo: declared } : p;
    });
  }

  /**
   * the newest settled version that came with a verified signed build, or undefined. settled = older
   * than the window a new version is cautioned for. the version right before isn't the one to ask: whoever
   * publishes one unsigned version can publish two, and the second would then look like the habit.
   * stable versions are compared with stable ones and pre-releases with pre-releases, since plenty of
   * projects sign one kind and not the other
   */
  private async lastSigned(system: 'npm' | 'pypi', name: string, version: string, history: readonly DatedVersion[]): Promise<string | undefined> {
    const settledBy = Date.now() - RECENT_DAYS * DAY;
    const pre = isPrerelease(version);
    const settled = history
      .flatMap((d) => (d.version && d.version !== version && d.at < settledBy && isPrerelease(d.version) === pre ? [d.version] : []))
      .slice(-SETTLED_VERSIONS)
      .reverse();
    const signed = await Promise.all(settled.map(async (v) => (await this.deps.provenance(system, name, v)).some((p) => p.verified)));
    return settled[signed.indexOf(true)];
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

  // beautifulsoup -> beautifulsoup4: the old generation came first, a squat can only come after
  private async successor(name: string, look: Lookalike, firstRelease: () => Promise<Date | undefined | null>, soft: ReturnType<typeof softly>): Promise<Lookalike> {
    const created = this.registry.created?.bind(this.registry);
    if (!created || !numberedAfter(look.name, name)) return look;
    const [mine, theirs] = await Promise.all([firstRelease(), soft(created(look.name), 'package age lookup', null)]);
    return mine && theirs && mine.getTime() < theirs.getTime() ? { ...look, successor: true } : look;
  }

  // the publisher can put any repo in its metadata, but only the repo owner controls what's in the repo
  private async backlink(pkg: RegistryPackage, repo: RepoRef): Promise<Backlink> {
    const { name } = pkg;
    const file = this.registry.manifest;
    const paths = this.registry.manifestPaths?.(name) ?? (!file ? [] : this.registry.nestedManifest && !repo.path ? [file, `${name}/${file}`] : [file]);
    if (!paths.length) return NONE;
    const label = file ?? 'project file';

    // any candidate naming this package wins: a monorepo's root names one package, its subfolders
    // the others. the first path settles most packages, so the rest are only read (together) if it doesn't.
    const read = (p: string) => this.gh.rawText(repo, p).then((t) => (t === undefined ? undefined : { path: p, name: this.registry.claimedName(t, p) }));
    const head = await read(paths[0]!);
    const claims = head?.name && this.registry.same(head.name, name) ? [head] : [head, ...(await Promise.all(paths.slice(1).map(read)))];
    const mine = claims.find((c) => c?.name && this.registry.same(c.name, name));
    if (mine) return mine.path === file ? { status: 'match' } : { status: 'match', file: mine.path };
    if (!claims.some(Boolean)) return inconclusive(`No ${label} at the ${repo.path ? 'declared directory' : 'repo root'}`);
    const claimed = claims.find((c) => c?.name)?.name;
    if (!claimed) return inconclusive(`Source ${label} has no package name (often a monorepo root)`);

    // the registry agreeing the repo belongs to that other package makes this one either a sibling
    // from the same monorepo or a borrower. who can publish each tells them apart.
    const other = await this.registry.lookup(claimed);
    if (!other?.repos.some((r) => sameRepo(r, repo))) return { status: 'mismatch', claimedName: claimed, confirmed: false };
    const [a, b] = await Promise.all([this.ownersOf(pkg), this.ownersOf(other)]);
    const sameOwner = a?.length && b?.length ? a.some((o) => b.includes(o)) : undefined;
    return sameOwner === undefined ? { status: 'mismatch', claimedName: claimed, confirmed: true } : { status: 'mismatch', claimedName: claimed, confirmed: true, sameOwner };
  }

  private async ownersOf(p: RegistryPackage): Promise<string[] | undefined> {
    return p.owners ?? (await this.registry.owners?.(p.name));
  }
}

const daysSince = (d: Date) => Math.max(0, Math.floor((Date.now() - d.getTime()) / DAY));
const NONE: Backlink = { status: 'none' };
const inconclusive = (reason: string): Backlink => ({ status: 'inconclusive', reason });

/** base plus a version number: beautifulsoup4, jinja2 */
const numberedAfter = (next: string, base: string): boolean =>
  next.length > base.length && next.toLowerCase().startsWith(base.toLowerCase()) && /^\d{1,2}$/.test(next.slice(base.length));
