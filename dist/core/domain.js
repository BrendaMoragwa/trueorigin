// domain names: which part someone owns (public suffix list), look-alike letters, and the
// decoy words phishing domains wrap around a real name (pytorch-download.org, get-nextjs.com).
import { domainToASCII } from 'node:url';
import { CONFUSABLES } from './confusables.js';
/**
 * https://publicsuffix.org rules. registrable("docs.pytorch.org") = "pytorch.org", but
 * registrable("pytorch.github.io") = "pytorch.github.io": github.io is a suffix anyone can sit under.
 */
export class SuffixList {
    rules;
    wild;
    exceptions;
    constructor(rules, wild, exceptions) {
        this.rules = rules;
        this.wild = wild;
        this.exceptions = exceptions;
    }
    static parse(text) {
        const rules = new Set();
        const wild = new Set();
        const exceptions = new Set();
        for (const line of text.split(/\r?\n/)) {
            const rule = line.trim().split(/\s/)[0];
            if (!rule || rule.startsWith('//'))
                continue;
            if (rule.startsWith('!'))
                exceptions.add(ascii(rule.slice(1)));
            else if (rule.startsWith('*.'))
                wild.add(ascii(rule.slice(2)));
            else
                rules.add(ascii(rule));
        }
        if (rules.size < 1000)
            throw new Error('public suffix list looks truncated');
        return new SuffixList(rules, wild, exceptions);
    }
    /** undefined when the host is itself a suffix (com, github.io) */
    registrable(host) {
        const labels = host.split('.');
        // first match from the left is the longest rule
        for (let i = 0; i < labels.length; i++) {
            const rest = labels.slice(i).join('.');
            const size = this.exceptions.has(rest) ? labels.length - i - 1 : this.rules.has(rest) || (i + 1 < labels.length && this.wild.has(labels.slice(i + 1).join('.'))) ? labels.length - i : undefined;
            if (size !== undefined)
                return size < labels.length ? labels.slice(labels.length - size - 1).join('.') : undefined;
        }
        return labels.length > 1 ? labels.slice(-2).join('.') : undefined; // the implicit "*" rule
    }
}
const ascii = (name) => domainToASCII(name) || name;
// look-alike letters, per unicode's security mechanisms (UTS #39, https://www.unicode.org/reports/tr39/)
let table;
const confusables = () => {
    if (table)
        return table;
    const map = new Map();
    const parts = CONFUSABLES.split(' ');
    for (let i = 0; i + 1 < parts.length; i += 2)
        map.set(parseInt(parts[i], 16), parts[i + 1]);
    return (table = map);
};
const mapped = (name, keepAscii) => [...name.normalize('NFD')].map((ch) => (keepAscii && ch < '\x80' ? ch : (confusables().get(ch.codePointAt(0)) ?? ch))).join('');
/** UTS #39 skeleton: two names that look the same to a reader have the same skeleton */
export const skeleton = (name) => mapped(name, false).normalize('NFD');
/**
 * the plain latin a name passes for, or undefined if it doesn't pass for any (pytorch with a
 * greek o -> pytorch). only other-script letters are swapped, so an accent or an umlaut, which a
 * reader can see, keeps a name from passing.
 */
export function readsAsLatin(name) {
    const s = mapped(name, true).normalize('NFC');
    return s !== name && /^[a-z0-9.-]+$/.test(s) ? s : undefined;
}
const LETTER = /\p{L}/u;
const LATIN = /\p{Script_Extensions=Latin}/u;
// latin next to these is normal in chinese, japanese and korean names ("highly restrictive" in UTS #39)
const WITH_LATIN = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
/** a label that mixes latin with cyrillic, greek and so on: the browser rule for showing a name as xn-- */
export function mixesScripts(name) {
    return name.split('.').some((label) => {
        let latin = false;
        let other = false;
        for (const ch of label) {
            if (!LETTER.test(ch))
                continue;
            if (LATIN.test(ch))
                latin = true;
            else if (!WITH_LATIN.test(ch))
                other = true;
        }
        return latin && other;
    });
}
// words around a real name: get-pytorch, pytorch-download, rust-lang. joined forms are a short list,
// since a word like "app" inside a name is usually part of it.
const DECOY_WORDS = new Set([
    'get', 'download', 'downloads', 'install', 'installer', 'setup', 'official', 'app', 'web', 'site', 'online', 'free',
    'mirror', 'docs', 'doc', 'lang', 'the', 'my', 'try', 'use', 'hq', 'cdn', 'release', 'releases', 'update', 'updates',
    'secure', 'real', 'original', 'js', 'dev', 'home', 'pro', 'latest', 'new', 'http', 'project', 'projects', 'pkg',
]);
const JOINED_PREFIX = /^(?:get|try|download|install|official|the|my)(?=[a-z0-9]{3})/;
const JOINED_SUFFIX = /(?<=[a-z0-9]{3})(?:downloads?|install(?:er)?|official|app|lang|js|hq|docs|online|site|web|projects?|pkg)$/;
/** project names a site name could stand for, the name itself first: nextjs -> next, pytorch-download -> pytorch */
export function siteNames(label) {
    const out = new Set([label]);
    const words = label.split('-');
    const kept = words.filter((w) => !DECOY_WORDS.has(w));
    if (kept.length && kept.length < words.length)
        out.add(kept.join('-')).add(kept.join(''));
    for (const n of [...out])
        out.add(n.replace(JOINED_PREFIX, '')).add(n.replace(JOINED_SUFFIX, ''));
    return [...out].filter((n) => n.length >= 2 && /^[a-z0-9][a-z0-9-]*$/.test(n));
}
// labels that say nothing about the project: www.x.com, api.x.com, status.x.com. mcp.x.com is where
// x serves its mcp endpoint, not a site named after the "mcp" package
const INFRA = new Set(['www', 'api', 'mcp', 'm', 'static', 'assets', 'blog', 'beta', 'staging', 'status', 'mail', 'dl', 'en', 'learn', 'help', 'support']);
/** project names in the subdomains, nearest first: flask.palletsprojects.com -> flask (and paypal.com.evil.net -> paypal) */
export function subdomainNames(host, site) {
    if (!host.endsWith(`.${site}`))
        return [];
    const labels = host.slice(0, -site.length - 1).split('.').reverse();
    return labels.filter((l) => !INFRA.has(l) && !DECOY_WORDS.has(l)).flatMap(siteNames);
}
