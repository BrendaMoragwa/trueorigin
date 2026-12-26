// facts about a domain that don't come from the site itself: does it exist (dns), when was it
// registered (rdap), and which part of it someone owns (public suffix list).
import { SuffixList } from '../core/domain.js';
import { getJson, HttpError } from './http.js';
const DOH = 'https://dns.google/resolve';
const IANA_RDAP = 'https://data.iana.org/rdap/dns.json';
const PSL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const REFRESH_MS = 24 * 60 * 60 * 1000;
/** one fetch per day per process, failures not remembered */
function daily(load) {
    let memo;
    return () => {
        if (!memo || Date.now() - memo.at > REFRESH_MS) {
            const value = load();
            memo = { at: Date.now(), value };
            value.catch(() => (memo = undefined));
        }
        return memo.value;
    };
}
export class Dns {
    http;
    constructor(http) {
        this.http = http;
    }
    /** false = NXDOMAIN. undefined when the resolver couldn't say (SERVFAIL and the like) */
    async exists(host) {
        const j = await getJson(this.http, `${DOH}?name=${encodeURIComponent(host)}&type=A`);
        return j?.Status === 0 ? true : j?.Status === 3 ? false : undefined;
    }
    suffixes = daily(async () => {
        const res = await this.http.get(PSL);
        if (res.status !== 200)
            throw new HttpError(`publicsuffix.org returned ${res.status}`, res.status);
        return SuffixList.parse(res.body);
    });
}
/**
 * registration dates from the tld's own rdap server. only the servers IANA lists get added to the
 * http allowlist (`hosts` is shared with the client), so a bootstrap entry can't point us anywhere else.
 */
export class Rdap {
    http;
    hosts;
    constructor(http, hosts) {
        this.http = http;
        this.hosts = hosts;
    }
    servers = daily(async () => {
        const j = await getJson(this.http, IANA_RDAP);
        const byTld = new Map();
        for (const [tlds, urls] of j?.services ?? []) {
            const base = urls.find((u) => u.startsWith('https://'));
            if (!base)
                continue;
            this.hosts.add(new URL(base).hostname);
            for (const tld of tlds)
                byTld.set(tld.toLowerCase(), base.endsWith('/') ? base : `${base}/`);
        }
        if (!byTld.size)
            throw new HttpError('IANA rdap bootstrap is empty');
        return byTld;
    });
    /** undefined when the tld has no rdap (.io, .sh and .rs don't) */
    async lookup(domain) {
        const base = (await this.servers()).get(domain.slice(domain.lastIndexOf('.') + 1));
        if (!base)
            return undefined;
        const res = await this.http.get(`${base}domain/${encodeURIComponent(domain)}`);
        if (res.status === 404)
            return { registered: false };
        if (res.status !== 200)
            throw new HttpError(`${new URL(base).hostname} returned ${res.status}`, res.status);
        let events = [];
        try {
            events = JSON.parse(res.body).events ?? [];
        }
        catch {
            throw new HttpError(`Invalid JSON from ${new URL(base).hostname}`);
        }
        const t = Date.parse(events.find((e) => e.eventAction === 'registration')?.eventDate ?? '');
        return Number.isNaN(t) ? { registered: true } : { registered: true, created: new Date(t) };
    }
}
