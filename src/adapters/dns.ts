// facts about a domain that don't come from the site itself: does it exist (dns), when was it
// registered (rdap), and which part of it someone owns (public suffix list).

import { SuffixList } from '../core/domain.js';
import type { HttpClient } from '../core/types.js';
import { getJson, HttpError } from './http.js';

const DOH = 'https://dns.google/resolve';
const IANA_RDAP = 'https://data.iana.org/rdap/dns.json';
const PSL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const REFRESH_MS = 24 * 60 * 60 * 1000;

/** one fetch per day per process, failures not remembered */
function daily<T>(load: () => Promise<T>): () => Promise<T> {
  let memo: { at: number; value: Promise<T> } | undefined;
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
  constructor(private readonly http: HttpClient) {}

  /** false = NXDOMAIN. undefined when the resolver couldn't say (SERVFAIL and the like) */
  async exists(host: string): Promise<boolean | undefined> {
    const j = await getJson<{ Status?: number }>(this.http, `${DOH}?name=${encodeURIComponent(host)}&type=A`);
    return j?.Status === 0 ? true : j?.Status === 3 ? false : undefined;
  }

  readonly suffixes = daily(async () => {
    const res = await this.http.get(PSL);
    if (res.status !== 200) throw new HttpError(`publicsuffix.org returned ${res.status}`, res.status);
    return SuffixList.parse(res.body);
  });
}

export interface Registration {
  registered: boolean;
  created?: Date;
}

/**
 * registration dates from the tld's own rdap server. only the servers IANA lists get added to the
 * http allowlist (`hosts` is shared with the client), so a bootstrap entry can't point us anywhere else.
 */
export class Rdap {
  constructor(
    private readonly http: HttpClient,
    private readonly hosts: Set<string>,
  ) {}

  private readonly servers = daily(async () => {
    const j = await getJson<{ services?: [string[], string[]][] }>(this.http, IANA_RDAP);
    const byTld = new Map<string, string>();
    for (const [tlds, urls] of j?.services ?? []) {
      const base = urls.find((u) => u.startsWith('https://'));
      if (!base) continue;
      this.hosts.add(new URL(base).hostname);
      for (const tld of tlds) byTld.set(tld.toLowerCase(), base.endsWith('/') ? base : `${base}/`);
    }
    if (!byTld.size) throw new HttpError('IANA rdap bootstrap is empty');
    return byTld;
  });

  /** undefined when the tld has no rdap (.io, .sh and .rs don't) */
  async lookup(domain: string): Promise<Registration | undefined> {
    const base = (await this.servers()).get(domain.slice(domain.lastIndexOf('.') + 1));
    if (!base) return undefined;
    const res = await this.http.get(`${base}domain/${encodeURIComponent(domain)}`);
    if (res.status === 404) return { registered: false };
    if (res.status !== 200) throw new HttpError(`${new URL(base).hostname} returned ${res.status}`, res.status);
    let events: { eventAction?: string; eventDate?: string }[] = [];
    try {
      events = (JSON.parse(res.body) as { events?: typeof events }).events ?? [];
    } catch {
      throw new HttpError(`Invalid JSON from ${new URL(base).hostname}`);
    }
    const t = Date.parse(events.find((e) => e.eventAction === 'registration')?.eventDate ?? '');
    return Number.isNaN(t) ? { registered: true } : { registered: true, created: new Date(t) };
  }
}
