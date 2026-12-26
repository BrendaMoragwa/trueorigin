// one shape for every package registry: look a package up, get the repos it says it comes from,
// and read the name a repo claims for itself from its manifest file.
import { normalizePypi } from '../core/purl.js';
import { parseRepoUrl, repoSlug } from '../core/repo.js';
import { validName } from '../core/subject.js';
import { getJson } from './http.js';
import { declaredRepo, EXACT_VERSION } from './npm.js';
/** web urls (not github) a package lists as its homepage or docs, as a spreadable field */
export function homepagesFrom(urls) {
    const out = [...new Set(urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u) && !/^https?:\/\/(?:www\.)?github\.com\//i.test(u)))];
    return out.length ? { homepages: out } : {};
}
/** github repos from a list of urls, deduped, in order */
export function reposFrom(urls) {
    const out = [];
    for (const u of urls) {
        const r = u ? parseRepoUrl(u) : undefined;
        if (r && !out.some((o) => repoSlug(o) === repoSlug(r)))
            out.push(r);
    }
    return out;
}
/** `name = "x"` from one of the given [sections] of a toml file. good enough for manifests. */
export function tomlName(text, sections) {
    let section = '';
    for (const line of text.split(/\r?\n/)) {
        const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
        if (header) {
            section = header[1].trim();
            continue;
        }
        if (!sections.includes(section))
            continue;
        const m = /^\s*name\s*=\s*["']([^"']+)["']/.exec(line);
        if (m)
            return m[1];
    }
    return undefined;
}
function jsonName(text) {
    try {
        const j = JSON.parse(text);
        // private or workspaces = monorepo root, which isn't the package itself
        return typeof j.name === 'string' && j.private !== true && !j.workspaces ? j.name : undefined;
    }
    catch {
        return undefined;
    }
}
// a repo's manifest is attacker-controlled. a "name" that isn't a valid package name (say, an
// instruction aimed at whatever AI reads our output) is treated as no name at all.
const COMPOSER_NAME = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i;
export const onlyValid = (eco) => (name) => (name && validName(eco, name) ? name : undefined);
/** earliest valid date, as iso */
export function earliest(dates) {
    const times = dates.map((d) => Date.parse(d ?? '')).filter((t) => !Number.isNaN(t));
    return times.length ? new Date(Math.min(...times)).toISOString() : undefined;
}
const asDate = (iso) => (iso ? new Date(iso) : undefined);
/** account names, lowercased, junk dropped */
export const ownerNames = (names) => [...new Set(names.filter((n) => typeof n === 'string' && n.length > 0).map((n) => n.toLowerCase()))];
const enc = encodeURIComponent;
export class NpmSource {
    npm;
    deps;
    id = 'npm';
    manifest = 'package.json';
    nestedManifest = false; // npm has repository.directory for that
    provenanceSystem = 'npm';
    languages = ['javascript', 'typescript'];
    constructor(npm, deps) {
        this.npm = npm;
        this.deps = deps;
    }
    claimedName = (t) => onlyValid('npm')(jsonName(t));
    // monorepos without repository.directory usually keep packages in packages/<name>
    manifestPaths = (name) => ['package.json', `packages/${name.replace(/^@[^/]+\//, '')}/package.json`];
    same = (a, b) => a === b;
    guess = (r) => r.repo;
    async lookup(name, version) {
        const m = await this.npm.manifest(name, version);
        if (!m)
            return undefined;
        const { ref, raw } = declaredRepo(m);
        return {
            name: m.name,
            version: m.version,
            // manifest() falls back to latest; only exact versions count as missing (tags and ranges move)
            ...(version && EXACT_VERSION.test(version) && m.version !== version && { versionMissing: true }),
            repos: ref ? [ref] : [],
            ...(raw && { rawRepo: raw }),
            ...(m.deprecated ? { deprecated: true } : {}),
            ...(m.dist?.attestations ? { attested: true } : {}),
            ...(/-security$/.test(m.version) && ref?.owner === 'npm' && ref.repo === 'security-holder' && { securityHolder: true }),
            ...(/^0.0.0-stage/.test(m.version) && { staging: true }),
            ...homepagesFrom([m.homepage]),
        };
    }
    // deps.dev is much smaller than npm's full packument, but can take a day to index a new package
    async created(name) {
        const r = await this.deps.releases('npm', name).catch(() => undefined);
        return r?.first ?? this.npm.created(name);
    }
    // the registry's own access list. a version's `maintainers` field comes from the publisher's upload
    // (manifest confusion), so an impersonator could list the real maintainers there.
    async owners(name) {
        const accounts = await this.npm.collaborators(name);
        return accounts && ownerNames(accounts);
    }
}
export class PypiSource {
    http;
    id = 'pypi';
    manifest = 'pyproject.toml';
    nestedManifest = true;
    provenanceSystem = 'pypi';
    languages = ['python', 'jupyter notebook'];
    constructor(http) {
        this.http = http;
    }
    claimedName = (t) => onlyValid('pypi')(tomlName(t, ['project', 'tool.poetry']));
    same = (a, b) => normalizePypi(a) === normalizePypi(b);
    guess = (r) => r.repo;
    async lookup(name, version) {
        const pinned = version ? await getJson(this.http, `https://pypi.org/pypi/${enc(name)}/${enc(version)}/json`) : undefined;
        const j = pinned ?? (await getJson(this.http, `https://pypi.org/pypi/${enc(name)}/json`));
        if (!j)
            return undefined;
        const urls = j.info.project_urls ?? {};
        // "Source"/"Repository" style keys first, then everything else
        const keyed = Object.entries(urls).sort(([a], [b]) => rank(a) - rank(b)).map(([, u]) => u);
        const released = earliest((j.urls ?? []).map((u) => u.upload_time_iso_8601));
        const org = j.ownership?.organization;
        const owners = ownerNames([...(j.ownership?.roles ?? []).map((r) => r.user), org && `org:${org}`]);
        return {
            name: j.info.name,
            ...(j.info.version && { version: j.info.version }),
            ...(version && !pinned && { versionMissing: true }),
            repos: reposFrom([...keyed, j.info.home_page, j.info.download_url]),
            ...(released && { released }),
            ...(owners.length && { owners }),
            // not every project url is a site of theirs (funding, chat, twitter), so only home and docs keys
            ...homepagesFrom([
                j.info.home_page,
                ...Object.entries(urls)
                    .filter(([k]) => /home|doc|website/i.test(k))
                    .sort(([a], [b]) => Number(/doc/i.test(a)) - Number(/doc/i.test(b))) // homepage before docs
                    .map(([, u]) => u),
            ]),
        };
    }
    // same url as an unpinned lookup, so normally a cache hit
    async created(name) {
        const j = await getJson(this.http, `https://pypi.org/pypi/${enc(name)}/json`);
        return asDate(earliest(Object.values(j?.releases ?? {}).flat().map((f) => f.upload_time_iso_8601)));
    }
}
const rank = (key) => (/source|repo|code|github/i.test(key) ? 0 : 1);
export class CargoSource {
    http;
    id = 'cargo';
    manifest = 'Cargo.toml';
    nestedManifest = true;
    languages = ['rust'];
    constructor(http) {
        this.http = http;
    }
    claimedName = (t) => onlyValid('cargo')(tomlName(t, ['package']));
    // crates.io treats - and _ as the same, case-insensitively
    same = (a, b) => a.toLowerCase().replace(/_/g, '-') === b.toLowerCase().replace(/_/g, '-');
    guess = (r) => r.repo;
    async lookup(name, version) {
        const [j, exact] = await Promise.all([
            getJson(this.http, `https://crates.io/api/v1/crates/${enc(name)}`),
            version ? getJson(this.http, `https://crates.io/api/v1/crates/${enc(name)}/${enc(version)}`) : undefined,
        ]);
        if (!j)
            return undefined;
        const c = j.crate;
        // like the other registries: the asked-for version if it exists, otherwise the latest
        const found = !!version && !!exact?.version;
        const resolved = found ? version : (c.max_stable_version ?? c.max_version);
        const downloads = c.recent_downloads ? { count: c.recent_downloads, period: 'quarter' } : undefined; // "recent" = 90 days
        const released = earliest([j.versions?.find((v) => v.num === resolved)?.created_at]);
        return {
            name: c.name,
            ...(resolved && { version: resolved }),
            ...(version && !found && { versionMissing: true }),
            ...(downloads && { downloads }),
            repos: reposFrom([c.repository, c.homepage]),
            ...(released && { released }),
            ...homepagesFrom([c.homepage, c.documentation]),
        };
    }
    async created(name) {
        const j = await getJson(this.http, `https://crates.io/api/v1/crates/${enc(name)}`);
        return asDate(earliest([j?.crate.created_at]));
    }
    async owners(name) {
        const j = await getJson(this.http, `https://crates.io/api/v1/crates/${enc(name)}/owners`);
        return j ? ownerNames(j.users?.map((u) => u.login) ?? []) : undefined;
    }
}
export class GemSource {
    http;
    id = 'gem';
    nestedManifest = false;
    languages = ['ruby'];
    constructor(http) {
        this.http = http;
    }
    claimedName = () => undefined;
    same = (a, b) => a === b;
    guess = (r) => r.repo;
    async lookup(name) {
        const j = await getJson(this.http, `https://rubygems.org/api/v1/gems/${enc(name)}.json`);
        if (!j)
            return undefined;
        const released = earliest([j.version_created_at]);
        return {
            name: j.name,
            ...(j.version && { version: j.version }),
            repos: reposFrom([j.source_code_uri, j.homepage_uri, j.bug_tracker_uri]),
            ...(released && { released }),
            ...homepagesFrom([j.homepage_uri]),
        };
    }
}
export class ComposerSource {
    http;
    id = 'composer';
    manifest = 'composer.json';
    nestedManifest = false;
    languages = ['php'];
    constructor(http) {
        this.http = http;
    }
    claimedName = (t) => {
        const n = jsonName(t);
        return n && COMPOSER_NAME.test(n) ? n : undefined;
    };
    same = (a, b) => a.toLowerCase() === b.toLowerCase();
    guess = (r) => `${r.owner}/${r.repo}`;
    async lookup(name) {
        if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(name))
            return undefined;
        const [vendor, pkg] = name.toLowerCase().split('/');
        const j = await getJson(this.http, `https://repo.packagist.org/p2/${enc(vendor)}/${enc(pkg)}.json`);
        const latest = j?.packages?.[name.toLowerCase()]?.[0];
        if (!latest)
            return undefined;
        const released = earliest([latest.time]);
        return {
            name: name.toLowerCase(),
            ...(latest.version && { version: latest.version }),
            repos: reposFrom([latest.source?.url, latest.support?.source, latest.homepage]),
            ...(released && { released }),
            ...homepagesFrom([latest.homepage]),
        };
    }
}
