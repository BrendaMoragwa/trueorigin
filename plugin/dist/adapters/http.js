import { setTimeout as sleep } from 'node:timers/promises';
// the only hosts we ever talk to. user input never becomes a request url directly.
export const ALLOWED_HOSTS = new Set([
    'registry.npmjs.org',
    'api.npmjs.org',
    'api.deps.dev',
    'api.github.com',
    'raw.githubusercontent.com',
    'pypi.org',
    'crates.io',
    'rubygems.org',
    'repo.packagist.org',
    'api.nuget.org',
    'azuresearch-usnc.nuget.org',
    'repo1.maven.org',
    'packages.ecosyste.ms',
    'hugovk.dev',
    // site checks
    'dns.google',
    'data.iana.org',
    'publicsuffix.org',
]);
// crates.io rejects requests without a descriptive user agent
const USER_AGENT = 'trueorigin (+https://github.com/BrendaMoragwa/trueorigin)';
// npm 429s big scans for a second or two. a long Retry-After (github) fails fast
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const RETRY_DELAYS_MS = [500, 1500];
const MAX_RETRY_AFTER_MS = 5000;
const TTL_OK = 6 * 60 * 60 * 1000;
const TTL_MISS = 30 * 60 * 1000;
const MAX_REDIRECTS = 3;
export class HttpError extends Error {
    status;
    name = 'HttpError';
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
export function assertAllowed(url, extra) {
    if (url.protocol !== 'https:' || !(ALLOWED_HOSTS.has(url.hostname) || extra?.has(url.hostname)) || url.username || url.password || url.port) {
        throw new HttpError(`Blocked request to non-allowlisted URL: ${url.origin}`);
    }
}
export class FetchHttpClient {
    opts;
    inflight = new Map();
    fetchFn;
    constructor(opts = {}) {
        this.opts = opts;
        this.fetchFn = opts.fetch ?? fetch;
    }
    get(url) {
        // dedupe: e.g. several deps pointing at the same repo
        let p = this.inflight.get(url);
        if (!p) {
            p = this.load(url).finally(() => this.inflight.delete(url));
            this.inflight.set(url, p);
        }
        return p;
    }
    async load(url) {
        const cached = await this.opts.cache?.get(url);
        if (cached)
            return cached;
        const result = await this.fetchRetrying(new URL(url));
        if (result.status === 200 || result.status === 404) {
            await this.opts.cache?.set(url, result, result.status === 200 ? TTL_OK : TTL_MISS);
        }
        return result;
    }
    async fetchRetrying(url) {
        const delays = this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
        for (let attempt = 0;; attempt++) {
            const { retryAfterMs, ...res } = await this.fetchFollowing(url);
            const delay = delays[attempt];
            if (!RETRY_STATUS.has(res.status) || delay === undefined)
                return res;
            // jitter, so a burst doesn't retry in step
            const wait = retryAfterMs ?? delay * (0.5 + Math.random());
            if (wait > MAX_RETRY_AFTER_MS)
                return res;
            await sleep(wait);
        }
    }
    async fetchFollowing(start) {
        let url = start;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            assertAllowed(url, this.opts.rdapHosts); // check every hop, not just the first url
            const res = await this.fetchFn(url, {
                headers: this.headers(url),
                redirect: 'manual',
                signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
            });
            const location = res.headers.get('location');
            if (res.status >= 300 && res.status < 400 && location) {
                await res.body?.cancel();
                url = new URL(location, url);
                continue;
            }
            const retryAfterMs = RETRY_STATUS.has(res.status) ? retryAfter(res.headers.get('retry-after')) : undefined;
            return { status: res.status, body: await readCapped(res, this.opts.maxBytes ?? 8 * 1024 * 1024), ...(retryAfterMs !== undefined && { retryAfterMs }) };
        }
        throw new HttpError(`Too many redirects: ${start.origin}${start.pathname}`);
    }
    headers(url) {
        const h = { 'user-agent': this.opts.userAgent ?? USER_AGENT, accept: 'application/json' };
        if (this.opts.rdapHosts?.has(url.hostname))
            h.accept = 'application/rdap+json, application/json';
        // never send the token anywhere but the github api
        if (url.hostname === 'api.github.com') {
            h.accept = 'application/vnd.github+json';
            if (this.opts.githubToken)
                h.authorization = `Bearer ${this.opts.githubToken}`;
        }
        return h;
    }
}
/** Retry-After as seconds or an http date, in ms */
function retryAfter(header) {
    if (!header)
        return undefined;
    const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}
async function readCapped(res, maxBytes) {
    if (!res.body)
        return '';
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel();
            throw new HttpError(`Response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}
/** undefined on 404, throws on anything else that isn't a 200 */
export async function getJson(http, url) {
    const r = await http.get(url);
    if (r.status === 404)
        return undefined;
    if (r.status === 403 || r.status === 429)
        throw new HttpError(`Rate limited by ${new URL(url).hostname}${url.includes('api.github.com') ? ' (set GITHUB_TOKEN to raise the limit)' : ''}`, r.status);
    if (r.status !== 200)
        throw new HttpError(`${new URL(url).hostname} returned ${r.status}`, r.status);
    try {
        return JSON.parse(r.body);
    }
    catch {
        throw new HttpError(`Invalid JSON from ${new URL(url).hostname}`);
    }
}
