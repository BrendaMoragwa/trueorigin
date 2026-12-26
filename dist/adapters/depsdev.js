import { parseRepoUrl, repoSlug } from '../core/repo.js';
import { getJson } from './http.js';
// deps.dev already verifies npm/pypi attestations against sigstore, so we use its `verified` flag
// instead of pulling in a sigstore client. https://docs.deps.dev/api/v3/
const BASE = 'https://api.deps.dev/v3';
// relations backed by a signature. UNVERIFIED_METADATA is just a package claiming the repo,
// and GO_ORIGIN is the module path itself, so neither proves anything.
const SIGNED = new Set(['SLSA_ATTESTATION', 'PYPI_PUBLISH_ATTESTATION']);
export class DepsDev {
    http;
    constructor(http) {
        this.http = http;
    }
    /** a repo's homepage and stars, without spending the github api's rate limit */
    async project(r) {
        const j = await getJson(this.http, `${BASE}/projects/${encodeURIComponent(`github.com/${repoSlug(r)}`)}`);
        if (!j)
            return undefined;
        return { ...(typeof j.homepage === 'string' && j.homepage && { homepage: j.homepage }), ...(typeof j.starsCount === 'number' && { stars: j.starsCount }) };
    }
    /** first and latest release. 49KB for preact's 293 versions, so only fetched when needed */
    async releases(system, name) {
        const p = await getJson(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}`);
        const dated = (p?.versions ?? []).flatMap((v) => {
            const t = Date.parse(v.publishedAt ?? '');
            return Number.isNaN(t) ? [] : [{ t, isDefault: !!v.isDefault }];
        });
        if (!dated.length)
            return undefined;
        const times = dated.map((d) => d.t);
        const latest = dated.find((d) => d.isDefault)?.t ?? Math.max(...times);
        return { first: new Date(Math.min(...times)), latest: new Date(latest) };
    }
    /** declared links for one version (deps.dev resolves maven's inherited parent poms for us) */
    async sourceLinks(system, name, version) {
        const v = await this.version(system, name, version);
        if (!v)
            return undefined;
        // SOURCE_REPO first, then anything else that might be a repo (homepage, issue tracker)
        const links = [...(v.links ?? [])].sort((a, b) => Number(b.label === 'SOURCE_REPO') - Number(a.label === 'SOURCE_REPO'));
        return { urls: links.flatMap((l) => (l.url ? [l.url] : [])), ...(v.publishedAt && { publishedAt: v.publishedAt }) };
    }
    /** same request as provenance(), so it's usually already cached */
    async publishedAt(system, name, version) {
        const t = Date.parse((await this.version(system, name, version))?.publishedAt ?? '');
        return Number.isNaN(t) ? undefined : new Date(t);
    }
    async provenance(system, name, version) {
        const v = await this.version(system, name, version);
        if (!v)
            return [];
        const seen = new Set();
        const out = [];
        for (const a of [...(v.slsaProvenances ?? []), ...(v.attestations ?? [])]) {
            const repo = a.sourceRepository ? parseRepoUrl(a.sourceRepository) : undefined;
            const key = `${repo ? repoSlug(repo) : '?'}|${!!a.verified}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push(repo ? { repo, verified: !!a.verified } : { verified: !!a.verified });
        }
        return out;
    }
    /** "npm:axios", "pypi:requests"... for packages with signed builds from this repo */
    async attestedPackages(repo) {
        const id = encodeURIComponent(`github.com/${repoSlug(repo)}`);
        const pv = await getJson(this.http, `${BASE}/projects/${id}:packageversions`);
        const names = new Set();
        for (const v of pv?.versions ?? []) {
            const k = v.versionKey;
            if (v.relationProvenance && SIGNED.has(v.relationProvenance) && k?.system && k.name)
                names.add(`${k.system.toLowerCase()}:${k.name}`);
        }
        return [...names];
    }
    version(system, name, version) {
        return getJson(this.http, `${BASE}/systems/${system}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`);
    }
    /** star count without spending github api quota */
    async stars(repo) {
        const id = encodeURIComponent(`github.com/${repoSlug(repo)}`);
        return (await getJson(this.http, `${BASE}/projects/${id}`))?.starsCount;
    }
}
