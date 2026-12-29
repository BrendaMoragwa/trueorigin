// fetching shared by the scripts that check a company's claim on a repo: build-skill-index.mjs
// every night, find-skill-sources.mjs when looking for companies to add.

import { SuffixList } from '../../dist/core/domain.js';
import { AUTHOR } from '../../dist/skills/official.js';
import { onSite } from '../../dist/skills/sources.js';

export const AGENT = 'trueorigin-skill-index';
const PSL = 'https://publicsuffix.org/list/public_suffix_list.dat';
// a docs page is a few hundred KB. the largest proof page on the list today is a little over 3 MB
const MAX_PAGE = 16 * 1024 * 1024;

export const firstLine = (e) => String(e?.stderr || e?.message || e).trim().split('\n')[0];

export async function retry(fn, waits = [2000, 8000]) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= waits.length) throw e;
      console.error(`retrying after: ${firstLine(e)}`);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

export async function suffixList() {
  const res = await fetch(PSL, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': AGENT } });
  if (!res.ok) throw new Error(`publicsuffix.org returned ${res.status}`);
  return SuffixList.parse(await res.text());
}

/** the page's text, or why there is none: `gone` is a definite no, `unread` means we couldn't find out */
export async function readPage(url, websites, timeout = 30_000) {
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeout), headers: { 'user-agent': AGENT, accept: 'text/html,*/*;q=0.8' } });
  } catch (e) {
    return { unread: e.cause?.code ?? e.name };
  }
  // a page that moved off the company's site no longer speaks for the company
  if (!onSite(res.url, websites)) return { gone: `now redirects to ${new URL(res.url).hostname}` };
  if (res.status === 404 || res.status === 410) return { gone: `returns ${res.status}` };
  if (!res.ok) return { unread: `status ${res.status}` };
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      chunks.push(chunk);
      if ((size += chunk.length) > MAX_PAGE) break;
    }
  } catch (e) {
    return { unread: e.cause?.code ?? e.name };
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut: size > MAX_PAGE };
}

/** a name as the index may show it, or undefined when it can't be shown as it is */
export function shown(name) {
  if (typeof name !== 'string') return undefined;
  const plain = name.normalize('NFKD').replace(/[^A-Za-z0-9 .,&'()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return AUTHOR.test(plain) ? plain : undefined;
}
