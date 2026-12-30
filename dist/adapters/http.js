import { request } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
// the only hosts we ever talk to. user input never becomes a request url directly.
export const ALLOWED_HOSTS = new Set([
    'registry.npmjs.org',
    'api.npmjs.org',
    'api.deps.dev',
    'api.github.com',
    'raw.githubusercontent.com',
    // skill checks: the repo tarball, one request with no api rate limit
    'codeload.github.com',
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
// the whole download, not just the headers. the hook has its own, shorter limit
const STREAM_TIMEOUT_MS = 5 * 60 * 1000;
const STREAM_IDLE_MS = 30_000;
export class HttpError extends Error {
    status;
    name = 'HttpError';
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
/** the body was bigger than the caller allows */
export class TooLargeError extends HttpError {
    name = 'TooLargeError';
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
    githubToken;
    constructor(opts = {}) {
        this.opts = opts;
        this.fetchFn = opts.fetch ?? fetch;
        this.githubToken = opts.githubToken;
    }
    get(url, maxBytes, timeoutMs) {
        // dedupe: e.g. several deps pointing at the same repo
        let p = this.inflight.get(url);
        if (!p) {
            p = this.load(url, maxBytes, timeoutMs).finally(() => this.inflight.delete(url));
            this.inflight.set(url, p);
        }
        return p;
    }
    async load(url, maxBytes, timeoutMs) {
        const cached = await this.opts.cache?.get(url);
        if (cached)
            return cached;
        const result = await this.fetchRetrying(new URL(url), maxBytes, timeoutMs);
        if (result.status === 200 || result.status === 404) {
            await this.opts.cache?.set(url, result, result.status === 200 ? TTL_OK : TTL_MISS);
        }
        return result;
    }
    /**
     * a body read as it arrives, for tarballs: same allowlist, redirects and retries, never cached.
     * node:https rather than fetch, whose body stream reads a 200 MB tarball about 4x slower
     */
    async getStream(url, maxBytes) {
        return this.retrying(() => this.streamFollowing(new URL(url), maxBytes));
    }
    /** a GET whose body is dropped unread: "is it there", without downloading a tarball to find out. not cached */
    async status(url) {
        const drop = async (res) => void (await res.body?.cancel());
        return (await this.retrying(() => this.fetchFollowing(new URL(url), drop))).status;
    }
    fetchRetrying(url, maxBytes = this.opts.maxBytes ?? 8 * 1024 * 1024, timeoutMs) {
        const read = async (res) => (await readCapped(res, maxBytes)).toString('utf8');
        // a long timeout leaves no time for a second try
        return this.retrying(() => this.fetchFollowing(url, read, timeoutMs), timeoutMs === undefined ? brokeOff : dropped);
    }
    async retrying(once, again = brokeOff) {
        const delays = this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
        let failed = false;
        for (let attempt = 0;; attempt++) {
            let got;
            try {
                got = await once();
            }
            catch (e) {
                // one retry, so a blip doesn't end as "could not verify" and offline stays quick
                if (failed || !again(e))
                    throw e;
                failed = true;
                await sleep(delays[0] ?? 0);
                attempt--; // the blip shouldn't use up one of the 429 waits
                continue;
            }
            const { retryAfterMs, ...res } = got;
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
    // the timeout covers the body too, so something big needs a longer one
    async fetchFollowing(start, read, timeoutMs = this.opts.timeoutMs ?? 10_000) {
        let url = start;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            assertAllowed(url, this.opts.rdapHosts); // check every hop, not just the first url
            const headers = this.headers(url);
            const res = await this.fetchFn(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
            // expired or revoked. everything asked for is public, so carry on at the lower limit without it
            if (res.status === 401 && headers.authorization) {
                await res.body?.cancel();
                this.githubToken = undefined;
                continue;
            }
            const location = res.headers.get('location');
            if (res.status >= 300 && res.status < 400 && location) {
                await res.body?.cancel();
                url = new URL(location, url);
                continue;
            }
            const retryAfterMs = RETRY_STATUS.has(res.status) ? retryAfter(res.headers.get('retry-after')) : undefined;
            return { status: res.status, body: await read(res), ...(retryAfterMs !== undefined && { retryAfterMs }) };
        }
        throw new HttpError(`Too many redirects: ${start.origin}${start.pathname}`);
    }
    async streamFollowing(start, maxBytes) {
        let url = start;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            assertAllowed(url, this.opts.rdapHosts);
            const at = url;
            // the signal covers the whole body, not just the headers. a connection gone quiet fails sooner
            const signal = AbortSignal.timeout(STREAM_TIMEOUT_MS);
            let stalled = false;
            // github builds big archives on the fly, and then sends them slowly until they're cached
            const cut = () => stalled ? `${at.hostname} stopped sending data for ${STREAM_IDLE_MS / 1000}s` : signal.aborted ? `the download from ${at.hostname} took over ${STREAM_TIMEOUT_MS / 60_000} minutes. GitHub may still be preparing it: try again in a minute` : undefined;
            const res = await new Promise((ok, fail) => {
                const req = request(at, { headers: this.headers(at), signal, timeout: STREAM_IDLE_MS }, ok);
                req.on('timeout', () => {
                    stalled = true;
                    req.destroy();
                });
                req.on('error', (e) => {
                    const why = cut();
                    fail(why ? new HttpError(why) : e);
                });
                req.end();
            });
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            if (status === 200)
                return { status, body: capped(res, maxBytes, cut) };
            res.destroy();
            if (status >= 300 && status < 400 && location) {
                url = new URL(location, url);
                continue;
            }
            const retryAfterMs = RETRY_STATUS.has(status) ? retryAfter(res.headers['retry-after'] ?? null) : undefined;
            return { status, body: [], ...(retryAfterMs !== undefined && { retryAfterMs }) };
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
            if (this.githubToken)
                h.authorization = `Bearer ${this.githubToken}`;
        }
        return h;
    }
}
// fetch throws a TypeError for connection errors, node:https an error code
const dropped = (e) => e instanceof TypeError || (e instanceof Error && /^(?:ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|ETIMEDOUT)/.test(String(e.code)));
const brokeOff = (e) => dropped(e) || (e instanceof Error && e.name === 'TimeoutError');
/** Retry-After as seconds or an http date, in ms */
function retryAfter(header) {
    if (!header)
        return undefined;
    const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}
async function readCapped(res, maxBytes) {
    if (!res.body)
        return Buffer.alloc(0);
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
            throw new TooLargeError(`Response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}
// stopping early ends the loop below, which destroys the response. `cut` says why the body was cut off, if we did it
async function* capped(body, maxBytes, cut) {
    let size = 0;
    try {
        for await (const chunk of body) {
            size += chunk.byteLength;
            if (size > maxBytes)
                throw new TooLargeError(`Response exceeded ${maxBytes} bytes`);
            yield chunk;
        }
    }
    catch (e) {
        const why = cut?.();
        throw why ? new HttpError(why) : e;
    }
}
/** undefined on 404, throws on anything else that isn't a 200 */
export async function getJson(http, url) {
    const r = await http.get(url);
    if (r.status === 404)
        return undefined;
    if (r.status === 403 || r.status === 429)
        throw new HttpError(`Rate limited by ${new URL(url).hostname}`, r.status);
    if (r.status !== 200)
        throw new HttpError(`${new URL(url).hostname} returned ${r.status}`, r.status);
    try {
        return JSON.parse(r.body);
    }
    catch {
        throw new HttpError(`Invalid JSON from ${new URL(url).hostname}`);
    }
}
