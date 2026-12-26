import { isQuiet } from '../core/popularity.js';
import { sameRepo } from '../core/repo.js';
import { softly } from './soft.js';
// typosquats are usually new, so a package next to a much bigger one needs some history to pass
const YOUNG_DAYS = 180;
const DAY = 86_400_000;
// compared with ===, so a failed stats lookup can't be mistaken for "no lookalike"
const STATS_FAILED = {};
// one adapter for every package registry. the registry-specific parts live in Registry
// (lookups, manifest parsing) and StatsSource (popularity, typo neighbours).
export class PackageAdapter {
    ecosystem;
    registry;
    stats;
    gh;
    deps;
    constructor(ecosystem, registry, stats, gh, deps) {
        this.ecosystem = ecosystem;
        this.registry = registry;
        this.stats = stats;
        this.gh = gh;
        this.deps = deps;
    }
    async prefetch(subjects) {
        await this.stats.prefetch?.(subjects.map((s) => s.name));
    }
    async collect(subject) {
        const errors = [];
        const soft = softly(errors);
        const base = {
            kind: 'package',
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
                soft(this.stats.stats(subject.name), 'look-alike check', {}),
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
        let age;
        const firstRelease = () => (age ??= this.registry.created ? soft(this.registry.created(pkg.name), 'package age lookup', null) : Promise.resolve(undefined));
        const neighbour = await this.judgeNeighbour(st, firstRelease);
        const lookalike = neighbour.lookalike && (await this.successor(pkg.name, neighbour.lookalike, firstRelease, soft));
        const lookalikeUnchecked = st === STATS_FAILED || neighbour.unchecked;
        // popular packages skip this, so most dependency lists cost nothing extra
        const quiet = st !== STATS_FAILED && isQuiet(st.downloads) && !pkg.securityHolder && !pkg.versionMissing && !pkg.staging;
        const [first, signed] = await Promise.all([quiet ? firstRelease() : undefined, repo ? this.followRenames(repo, provenance, soft) : provenance]);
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
            ...(pkg.securityHolder && { securityHolder: true }),
            ...(pkg.ownerVerified && { ownerVerified: true }),
            ...(pkg.staging && { staging: true }),
        };
    }
    // a renamed or transferred repo keeps redirecting: dulwich/dulwich is jelmer/dulwich. when the signed
    // build names another repo, ask github where both point now (rare, so the api quota is fine).
    // null = github couldn't be asked, so the disagreement can't be called either way.
    async followRenames(declared, provenance, soft) {
        const others = provenance.filter((p) => p.verified && p.repo && !sameRepo(p.repo, declared) && p.repo.owner !== declared.owner);
        if (!others.length)
            return provenance;
        const canon = (r) => this.gh.canonical(r).then((c) => c ?? r);
        const resolved = await soft(Promise.all([canon(declared), ...others.map((p) => canon(p.repo))]), 'repo rename lookup', null);
        if (!resolved)
            return null;
        const [home, ...moved] = resolved;
        // the build's repo is the declared one under its current name: record it under the declared name
        return provenance.map((p) => {
            const i = others.indexOf(p);
            return i >= 0 && sameRepo(moved[i], home) ? { ...p, repo: declared } : p;
        });
    }
    // downloads can be botted past the 100x rule, age can't, so a near giant comes down to age.
    // if the age lookup fails the result is "unchecked", never clean.
    async judgeNeighbour(st, firstRelease) {
        if (st.lookalike || !st.nearGiant)
            return { ...(st.lookalike && { lookalike: st.lookalike }), unchecked: false };
        // no date at all is treated like a failed lookup: "new" can't be ruled out
        const first = await firstRelease();
        if (!first)
            return { unchecked: true };
        const ageDays = daysSince(first);
        return ageDays < YOUNG_DAYS ? { lookalike: { ...st.nearGiant, subjectAgeDays: ageDays }, unchecked: false } : { unchecked: false };
    }
    // beautifulsoup -> beautifulsoup4: the old generation came first, a squat can only come after
    async successor(name, look, firstRelease, soft) {
        const created = this.registry.created?.bind(this.registry);
        if (!created || !numberedAfter(look.name, name))
            return look;
        const [mine, theirs] = await Promise.all([firstRelease(), soft(created(look.name), 'package age lookup', null)]);
        return mine && theirs && mine.getTime() < theirs.getTime() ? { ...look, successor: true } : look;
    }
    // the publisher can put any repo in its metadata, but only the repo owner controls what's in the repo
    async backlink(pkg, repo) {
        const { name } = pkg;
        const file = this.registry.manifest;
        const paths = this.registry.manifestPaths?.(name) ?? (!file ? [] : this.registry.nestedManifest && !repo.path ? [file, `${name}/${file}`] : [file]);
        if (!paths.length)
            return NONE;
        const label = file ?? 'project file';
        // any candidate naming this package wins: a monorepo's root names one package, its subfolders
        // the others. the first path settles most packages, so the rest are only read (together) if it doesn't.
        const read = (p) => this.gh.rawText(repo, p).then((t) => (t === undefined ? undefined : { path: p, name: this.registry.claimedName(t, p) }));
        const head = await read(paths[0]);
        const claims = head?.name && this.registry.same(head.name, name) ? [head] : [head, ...(await Promise.all(paths.slice(1).map(read)))];
        const mine = claims.find((c) => c?.name && this.registry.same(c.name, name));
        if (mine)
            return mine.path === file ? { status: 'match' } : { status: 'match', file: mine.path };
        if (!claims.some(Boolean))
            return inconclusive(`No ${label} at the ${repo.path ? 'declared directory' : 'repo root'}`);
        const claimed = claims.find((c) => c?.name)?.name;
        if (!claimed)
            return inconclusive(`Source ${label} has no package name (often a monorepo root)`);
        // the registry agreeing the repo belongs to that other package makes this one either a sibling
        // from the same monorepo or a borrower. who can publish each tells them apart.
        const other = await this.registry.lookup(claimed);
        if (!other?.repos.some((r) => sameRepo(r, repo)))
            return { status: 'mismatch', claimedName: claimed, confirmed: false };
        const [a, b] = await Promise.all([this.ownersOf(pkg), this.ownersOf(other)]);
        const sameOwner = a?.length && b?.length ? a.some((o) => b.includes(o)) : undefined;
        return sameOwner === undefined ? { status: 'mismatch', claimedName: claimed, confirmed: true } : { status: 'mismatch', claimedName: claimed, confirmed: true, sameOwner };
    }
    async ownersOf(p) {
        return p.owners ?? (await this.registry.owners?.(p.name));
    }
}
const daysSince = (d) => Math.max(0, Math.floor((Date.now() - d.getTime()) / DAY));
const NONE = { status: 'none' };
const inconclusive = (reason) => ({ status: 'inconclusive', reason });
/** base plus a version number: beautifulsoup4, jinja2 */
const numberedAfter = (next, base) => next.length > base.length && next.toLowerCase().startsWith(base.toLowerCase()) && /^\d{1,2}$/.test(next.slice(base.length));
