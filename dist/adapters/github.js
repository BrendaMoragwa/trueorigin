import { parseRepoUrl, sameRepo } from '../core/repo.js';
import { typoCandidates } from '../core/similarity.js';
import { getJson, HttpError } from './http.js';
import { BULK_LIMIT, declaredRepo } from './npm.js';
import { LOOKALIKE_MIN_WEEKLY, mostPopular } from './stats.js';
import { softly } from './soft.js';
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
// how much bigger a same-named repo has to be before we treat ours as a likely copy
const CLONE_MIN_STARS = 1000;
const CLONE_STAR_RATIO = 50;
const EMBEDDED_ADDRESS = /(?:^|[-_.])github[-_.]com[-_.]([a-z0-9][a-z0-9._-]*)$/;
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
const DAY = 86_400_000;
// a package can come out a little before its repo exists (published from a laptop, pushed later)
const TAKEOVER_SLACK = 30 * DAY;
// soft-failure labels of checks that could have found a copy. if any of these failed, the
// repo didn't really pass, it just wasn't fully checked.
const COPY_CHECKS = ['manifest lookup', 'registry lookup', 'name check', 'look-alike check', 'clone check'];
const seg = encodeURIComponent;
const summaries = (items) => (Array.isArray(items) ? items : []).flatMap((i) => {
    const r = !i.fork && ref(i.full_name);
    return r ? [{ repo: r, stars: i.stargazers_count ?? 0, ...(i.homepage && { homepage: i.homepage }), ...(i.created_at && { createdAt: i.created_at }) }] : [];
});
const ref = (fullName) => parseRepoUrl(`github.com/${fullName}`);
export class GitHubApi {
    http;
    constructor(http) {
        this.http = http;
    }
    repo(r) {
        return getJson(this.http, `${API}/repos/${seg(r.owner)}/${seg(r.repo)}`);
    }
    async orgVerified(owner) {
        return (await getJson(this.http, `${API}/orgs/${seg(owner)}`))?.is_verified;
    }
    // raw.githubusercontent.com doesn't count against the api rate limit
    async rawText(r, file) {
        const dir = r.path ? `${r.path.split('/').map(seg).join('/')}/` : '';
        const path = file.split('/').map(seg).join('/');
        const res = await this.http.get(`${RAW}/${seg(r.owner)}/${seg(r.repo)}/HEAD/${dir}${path}`);
        if (res.status === 404)
            return undefined;
        if (res.status !== 200)
            throw new HttpError(`raw.githubusercontent.com returned ${res.status}`, res.status);
        return res.body;
    }
    async mostStarredNamed(name) {
        const qs = encodeURIComponent(`${name} in:name fork:false`);
        const res = await getJson(this.http, `${API}/search/repositories?q=${qs}&sort=stars&order=desc&per_page=5`);
        return (res?.items ?? [])
            .filter((i) => i.name.toLowerCase() === name)
            .flatMap((i) => {
            const r = ref(i.full_name);
            return r ? [{ repo: r, stars: i.stargazers_count }] : [];
        });
    }
    /** an account's own repos, most recently pushed first: one call, with stars, website and age */
    async ownedRepos(login) {
        return summaries(await getJson(this.http, `${API}/users/${seg(login)}/repos?type=owner&sort=pushed&per_page=100`));
    }
    /** most starred repos whose readme or description mentions `text` */
    async mentioning(text) {
        const qs = encodeURIComponent(`"${text}" in:readme,description fork:false`);
        return summaries((await getJson(this.http, `${API}/search/repositories?q=${qs}&sort=stars&order=desc&per_page=10`))?.items);
    }
    /** current owner/name after renames/transfers (the api redirects) */
    async canonical(r) {
        const data = await this.repo(r);
        return data && ref(data.full_name);
    }
    /** is the repo there, asked of codeload, which has no api quota. undefined when the client can't just ask for a status */
    async exists(r) {
        if (!this.http.status)
            return undefined;
        const status = await this.http.status(`https://codeload.github.com/${seg(r.owner)}/${seg(r.repo)}/tar.gz/HEAD`);
        return status === 200 ? true : status === 404 ? false : undefined;
    }
}
const rateLimited = (e) => e instanceof HttpError && (e.status === 403 || e.status === 429);
export class GitHubAdapter {
    gh;
    npm;
    deps;
    registries;
    ecosystem = 'github';
    constructor(gh, npm, deps, registries) {
        this.gh = gh;
        this.npm = npm;
        this.deps = deps;
        this.registries = registries;
    }
    async collect(subject) {
        const requested = parseRepoUrl(subject.name);
        if (!requested)
            return { kind: 'github', exists: false, attestedPackages: [], errors: [] };
        let data;
        try {
            data = await this.gh.repo(requested); // anything but the quota running out is fatal: let it throw
        }
        catch (e) {
            if (!rateLimited(e))
                throw e;
            return this.collectWithoutApi(requested);
        }
        const repo = data && ref(data.full_name);
        if (!data || !repo)
            return { kind: 'github', exists: false, attestedPackages: [], errors: [] };
        const errors = [];
        const soft = softly(errors);
        // github's "primary language" picks which registries to ask first. the repo owner sets it,
        // so it never gets to skip a check.
        const lang = data.language?.toLowerCase();
        const id = await this.identify(repo, data, lang, soft);
        const created = Date.parse(data.created_at ?? '');
        const takeover = Number.isNaN(created) ? undefined : await soft(this.takeover(created, id), 'takeover check', null);
        const imitation = id.settled ? {} : await this.imitation(repo, data, lang, id, soft);
        const incomplete = !id.settled && errors.some((e) => COPY_CHECKS.some((label) => e.startsWith(label)));
        return {
            ...basics(data, repo, requested),
            ...(id.orgVerified !== undefined && { orgVerified: id.orgVerified }),
            attestedPackages: id.attestedPackages,
            ...(id.identity && { identity: id.identity }),
            ...(takeover && { takeover }),
            ...(takeover === null && { takeoverUnchecked: true }),
            ...imitation,
            ...(incomplete && { checksIncomplete: true }),
            errors,
        };
    }
    // api.github.com is out of quota. the sources with no quota still have something to say: codeload
    // (is it there), deps.dev (stars, signed builds) and the raw manifests (which package claims it).
    // renames can't be followed without the api, so a registry naming another repo is a question, not a
    // verdict, and the rules say what wasn't checked (repo-rules.ts, api-unavailable)
    async collectWithoutApi(repo) {
        const errors = [];
        const soft = softly(errors);
        const found = await soft(this.gh.exists(repo), 'repo lookup', undefined);
        if (found === false)
            return { kind: 'github', exists: false, attestedPackages: [], errors };
        const [project, attestedPackages, claims] = await Promise.all([
            soft(this.deps.project(repo), 'deps.dev lookup', undefined),
            soft(this.deps.attestedPackages(repo), 'deps.dev lookup', []),
            soft(this.claims(repo, false), 'manifest lookup', []),
        ]);
        let identity = best(claims);
        let lookalikeOf;
        if (!attestedPackages.length && identity?.status !== 'confirmed') {
            // no language to go by, so every registry gets asked
            const guessed = await soft(this.guesses(repo, claims, () => true, false), 'registry lookup', []);
            const confirmed = guessed.find((g) => g.status === 'confirmed');
            if (confirmed && identity?.status !== 'denied')
                identity = confirmed;
            // the name check runs on npm's numbers alone. only the last step, a rename, needs the api
            if (identity?.status !== 'confirmed')
                lookalikeOf = await soft(this.npmLookalike(repo, false), 'look-alike check', undefined);
        }
        return {
            kind: 'github',
            exists: true,
            repo,
            ...(project?.stars !== undefined && { stars: project.stars }),
            attestedPackages,
            ...(identity && { identity }),
            ...(lookalikeOf && { lookalikeOf }),
            apiUnavailable: { found: found === true },
            errors,
        };
    }
    // step 1: does any registry vouch for (or against) this repo?
    async identify(repo, data, lang, soft) {
        const [orgVerified, attestedPackages, claims] = await Promise.all([
            data.owner?.type === 'Organization' ? soft(this.gh.orgVerified(repo.owner), 'organization lookup', undefined) : undefined,
            soft(this.deps.attestedPackages(repo), 'deps.dev lookup', []),
            soft(this.claims(repo), 'manifest lookup', []),
        ]);
        // no manifest settled it, so try the repo's own name on the registries for its language first:
        // that confirms most real repos cheaply
        let identity = best(claims);
        let guessed = [];
        if (!data.fork && !attestedPackages.length && identity?.status !== 'confirmed') {
            guessed = await soft(this.guesses(repo, claims, (r) => this.speaks(r, lang)), 'registry lookup', []);
            const confirmed = guessed.find((g) => g.status === 'confirmed');
            if (confirmed && identity?.status !== 'denied')
                identity = confirmed;
        }
        const settled = data.fork || attestedPackages.length > 0 || identity?.status === 'confirmed' || identity?.status === 'denied';
        return { orgVerified, attestedPackages, identity, claims, guessed, settled };
    }
    // repojacking. registry records and signed builds point at a name, not an owner, so once the
    // name is re-registered they vouch for whoever holds it. a repo can't be younger than the
    // releases that point to it.
    async takeover(created, id) {
        const predates = (d) => !!d && d.getTime() + TAKEOVER_SLACK < created;
        const seen = new Set();
        for (const i of [id.identity, ...id.claims, ...id.guessed]) {
            if (i?.status !== 'confirmed' || seen.has(`${i.registry}:${i.name}`))
                continue;
            seen.add(`${i.registry}:${i.name}`);
            // npm's metadata has no dates, deps.dev does
            const released = i.released ? new Date(i.released) : i.registry === 'npm' && i.version ? await this.deps.publishedAt('npm', i.name, i.version) : undefined;
            if (predates(released))
                return { registry: i.registry, name: i.name, released: released.toISOString() };
        }
        for (const p of id.attestedPackages.slice(0, 2)) {
            const at = p.indexOf(':');
            const system = p.slice(0, at);
            const name = p.slice(at + 1);
            if ((system !== 'npm' && system !== 'pypi') || !name)
                continue;
            const latest = (await this.deps.releases(system, name))?.latest;
            if (predates(latest))
                return { registry: system, name, released: latest.toISOString() };
        }
        return undefined;
    }
    // step 2: no registry settled it, so check what the name might be copying.
    // cheapest and strongest checks first, stop at the first hit.
    async imitation(repo, data, lang, id, soft) {
        const embeds = await soft(this.embeddedAddress(repo), 'name check', undefined);
        if (embeds)
            return { embeds };
        // the repo owner sets its language, so it only ever saves time on repos that check out.
        // anything still unsettled here gets the npm check and every other registry too.
        const npmHit = await soft(this.npmLookalike(repo), 'look-alike check', undefined);
        if (npmHit)
            return { lookalikeOf: npmHit };
        const rest = await soft(this.guesses(repo, id.claims, (r) => !this.speaks(r, lang)), 'registry lookup', []);
        const lookalikeOf = await soft(this.registryLookalike(repo, [...id.guessed, ...rest]), 'look-alike check', undefined);
        if (lookalikeOf)
            return { lookalikeOf };
        // search is capped at 10 req/min unauthenticated, so it's the last resort
        const similarRepo = await soft(this.similar(repo, data.stargazers_count ?? 0), 'clone check', undefined);
        return similarRepo ? { similarRepo } : {};
    }
    /** unknown language = could be anything, so don't rule a registry out */
    speaks(r, lang) {
        return !lang || r.languages.includes(lang);
    }
    // the repo says "I'm package N" in package.json / pyproject.toml / Cargo.toml / pom.xml / ...
    // raw fetches are free (no api quota), so all manifests are read regardless of language:
    // impersonators copy manifests into repos of any shape.
    async claims(repo, resolve = true) {
        const found = await Promise.all(this.registries.map(async (r) => {
            if (!r.manifest)
                return undefined;
            const text = await this.gh.rawText(repo, r.manifest);
            const name = text && r.claimedName(text, r.manifest);
            return name ? this.judge(r, name, repo, r.manifest, true, resolve) : undefined;
        }));
        return found.filter((x) => !!x);
    }
    // registry lookups are real api calls (packagist and crates.io responses can be 0.5-1MB),
    // so callers pick which registries are worth asking
    async guesses(repo, claims, pick, resolve = true) {
        const found = await Promise.all(this.registries
            .filter((r) => r.guess && pick(r))
            .map((r) => {
            const name = r.guess(repo);
            if (claims.some((c) => c.registry === r.id && r.same(c.name, name)))
                return undefined;
            return this.judge(r, name, repo, 'repo name', false, resolve);
        }));
        return found.filter((x) => !!x);
    }
    /** `resolve` = github may be asked where a repo the registry names points now. without it a denial stays open */
    async judge(r, name, repo, via, claimed, resolve) {
        const pkg = await r.lookup(name);
        if (!pkg)
            return claimed ? { registry: r.id, name, via, status: 'unregistered' } : undefined;
        const id = { registry: r.id, name: pkg.name, via, ...(pkg.version && { version: pkg.version }), ...(pkg.released && { released: pkg.released }) };
        if (pkg.repos.some((x) => sameRepo(x, repo)))
            return { ...id, status: 'confirmed' };
        let official = pkg.repos[0];
        if (!official)
            return undefined;
        // registry metadata often still has the old name after a rename. only worth an api call for real claims.
        if (claimed && resolve)
            official = (await this.gh.canonical(official)) ?? official;
        if (sameRepo(official, repo))
            return { ...id, status: 'confirmed' };
        return resolve ? { ...id, status: 'denied', officialRepo: official } : { ...id, status: 'denied', officialRepo: official, unresolved: true };
    }
    // someone/https-github.com-berriai-litellm. works for any language, not just npm projects.
    async embeddedAddress(repo) {
        const rest = EMBEDDED_ADDRESS.exec(repo.repo)?.[1];
        if (!rest)
            return undefined;
        // owners can contain '-', so "berriai-litellm" could split more than one way. try a few.
        const splits = [...rest.matchAll(/[-_.]/g)].map((m) => m.index).filter((i) => i > 0 && i < rest.length - 1).slice(0, 3);
        for (const i of splits) {
            const owner = rest.slice(0, i);
            if (!OWNER.test(owner))
                continue;
            const found = await this.gh.canonical({ owner, repo: rest.slice(i + 1) });
            if (found && !sameRepo(found, repo))
                return found;
        }
        return undefined;
    }
    // e.g. someone/axois, someone/axios-official, someone/zod. one bulk npm call, no github quota.
    // `resolve` = github may be asked whether the real repo was renamed to this one. without it the hit stays open
    async npmLookalike(repo, resolve = true) {
        const name = repo.repo;
        const candidates = typoCandidates(name, BULK_LIMIT * 2 - 1);
        const exactOk = /^[a-z0-9][a-z0-9._-]*$/.test(name);
        const counts = await this.npm.weeklyDownloads(exactOk ? [name, ...candidates] : candidates);
        const exact = counts.get(name);
        const hit = exact !== undefined && exact >= LOOKALIKE_MIN_WEEKLY
            ? { name, downloads: { count: exact, period: 'week' } }
            : mostPopular(candidates, counts, LOOKALIKE_MIN_WEEKLY, name);
        if (!hit)
            return undefined;
        const m = await this.npm.manifest(hit.name);
        let official = m && declaredRepo(m).ref;
        // only flag when the package's own repo has the same name (axios -> axios/axios).
        // generic names like `config` live in differently named repos, so they're skipped.
        if (!official || official.repo !== hit.name || official.owner === repo.owner)
            return undefined;
        if (resolve)
            official = (await this.gh.canonical(official)) ?? official;
        if (sameRepo(official, repo))
            return undefined;
        return { registry: 'npm', name: hit.name, officialRepo: official, downloads: hit.downloads, exact: hit.name === name, ...(!resolve && { unresolved: true }) };
    }
    // same idea for the other registries, using the guesses already made. they have no bulk
    // download stats, so the real repo's star count stands in for popularity.
    async registryLookalike(repo, guessed) {
        for (const g of guessed) {
            const official = g.officialRepo;
            if (g.registry === 'npm' || g.status !== 'denied' || !official || official.repo !== repo.repo || official.owner === repo.owner)
                continue;
            const stars = (await this.deps.stars(official)) ?? 0;
            if (stars < CLONE_MIN_STARS)
                continue;
            const canon = (await this.gh.canonical(official)) ?? official;
            if (!sameRepo(canon, repo))
                return { registry: g.registry, name: g.name, officialRepo: canon, exact: true };
        }
        return undefined;
    }
    async similar(repo, stars) {
        const min = Math.max(CLONE_MIN_STARS, CLONE_STAR_RATIO * (stars + 1));
        return (await this.gh.mostStarredNamed(repo.repo)).find((c) => c.repo.owner !== repo.owner && c.stars >= min);
    }
}
function basics(data, repo, requested) {
    const parent = data.parent && ref(data.parent.full_name);
    return {
        kind: 'github',
        exists: true,
        repo,
        ...(!sameRepo(repo, requested) && { renamedFrom: requested }),
        ...(data.fork && { fork: parent ? { parent } : {} }),
        ...(data.archived && { archived: true }),
        ...(data.created_at && { createdAt: data.created_at, ageDays: Math.floor((Date.now() - Date.parse(data.created_at)) / DAY) }),
        ...(data.stargazers_count !== undefined && { stars: data.stargazers_count }),
    };
}
const ORDER = { confirmed: 0, denied: 1, unregistered: 2 };
const best = (ids) => [...ids].sort((a, b) => ORDER[a.status] - ORDER[b.status])[0];
