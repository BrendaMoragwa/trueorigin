// verified-sources.json: the companies whose skills count as official. every entry is a claim
// (this repo is this company's, and here is the page that says so) that the nightly index build
// checks for itself. see proof.ts and docs/adr/0004.
import { domainToUnicode } from 'node:url';
import { mixesScripts, readsAsLatin } from '../core/domain.js';
import { INDEX_BUDGET } from './budget.js';
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TOPIC = /^[a-z0-9][a-z0-9-]{0,49}$/;
const LISTING = /^(?:[\w.-]+\/)*[\w.-]+\.json$/;
/** https, and the host is one of the company's own sites or below one */
export function onSite(link, websites) {
    if (typeof link !== 'string' || !link.startsWith('https://'))
        return false;
    try {
        const host = new URL(link).hostname.toLowerCase();
        return websites.some((w) => host === w || host.endsWith(`.${w}`));
    }
    catch {
        return false;
    }
}
/** a page on GitHub itself. anyone can write one, GitHub's own organization included, so it speaks for no company */
export function onCodeHost(link) {
    try {
        return /^(?:www\.)?github\.com$/.test(new URL(link).hostname.toLowerCase());
    }
    catch {
        return false;
    }
}
/** every problem in the file, so one run fixes them all. empty = good */
export function sourceProblems(json) {
    const entries = json?.entries;
    if (!Array.isArray(entries) || !entries.length)
        return ['"entries" must be a non-empty list'];
    const problems = [];
    const repos = new Set();
    const names = new Set();
    for (const e of entries) {
        const name = typeof e?.company === 'string' && e.company ? e.company : '(no company name)';
        const bad = (why) => problems.push(`${name}: ${why}`);
        if (names.has(name))
            bad('listed twice');
        names.add(name);
        const sites = Array.isArray(e.websites) ? e.websites : [];
        if (!sites.length || !sites.every((w) => typeof w === 'string' && DOMAIN.test(w)))
            bad('"websites" must be a list like ["example.com"]');
        else
            for (const w of sites)
                if (disguised(w))
                    bad(`"${w}" is written in letters that pass for other letters`);
        approvalProblems(e, bad);
        if (!Array.isArray(e.repos) || !(e.repos.length || e.index)) {
            bad('needs at least one repo, or an "index"');
            continue;
        }
        for (const r of e.repos) {
            const what = `${String(r?.repo)}`;
            if (!REPO.test(String(r?.repo)))
                bad(`${what}: "repo" must look like owner/name`);
            else if (repos.has(r.repo.toLowerCase()))
                bad(`${what}: listed twice`);
            else
                repos.add(r.repo.toLowerCase());
            if (r.state !== 'current' && r.state !== 'retired')
                bad(`${what}: "state" must be current or retired`);
            if (!onSite(r.proof, sites))
                bad(`${what}: "proof" must be a page on the company's own website`);
            else if (onCodeHost(r.proof))
                bad(`${what}: "proof" can't be a page on GitHub itself, where anyone can write one`);
            // a page that repeats its own address back would name whatever repo the address names
            else if (new URL(r.proof).search)
                bad(`${what}: "proof" can't have a query string`);
            if (r.marketplace !== undefined && typeof r.marketplace !== 'boolean')
                bad(`${what}: "marketplace" must be true or false`);
            approvalProblems(r, (why) => bad(`${what}: ${why}`));
        }
        if (e.index && !onSite(e.index.url, sites))
            bad('index: "url" must be on the company\'s own website');
    }
    const { directories, community } = json;
    if (directories !== undefined) {
        if (!Array.isArray(directories))
            problems.push('"directories" must be a list');
        else {
            for (const d of directories) {
                const what = `directories: ${String(d?.repo)}`;
                // a directory can be a company's own repo too (anthropic's marketplace is anthropic's). the build reads it once as each
                if (!REPO.test(String(d?.repo)))
                    problems.push(`${what}: "repo" must look like owner/name`);
                if (!LISTING.test(String(d?.file)) || d.file.split('/').includes('..'))
                    problems.push(`${what}: "file" must be a json file path inside the repo`);
            }
        }
    }
    if (community !== undefined) {
        const c = community;
        if (!Array.isArray(c?.topics) || !c.topics.length || !c.topics.every((t) => typeof t === 'string' && TOPIC.test(t)))
            problems.push('community: "topics" must be a list of GitHub topics');
        if (!Number.isInteger(c?.min_stars) || c.min_stars < 1)
            problems.push('community: "min_stars" must be a whole number of 1 or more');
        if (!Number.isInteger(c?.max_repos) || c.max_repos < 1 || c.max_repos > 1000)
            problems.push('community: "max_repos" must be between 1 and 1000');
        if (typeof c?.max_mib !== 'number' || !(c.max_mib > 0) || c.max_mib * 1024 * 1024 >= INDEX_BUDGET)
            problems.push(`community: "max_mib" must be more than 0 and under the index's ${INDEX_BUDGET / 1024 / 1024}`);
    }
    return problems;
}
function approvalProblems(s, bad) {
    if (!s.approved_by !== !s.approved_on)
        bad('"approved_by" and "approved_on" go together');
    if (s.approved_by !== undefined && (typeof s.approved_by !== 'string' || !s.approved_by.trim()))
        bad('"approved_by" must be a name');
    if (s.approved_on !== undefined && !DAY.test(String(s.approved_on)))
        bad('"approved_on" must be yyyy-mm-dd');
}
/** an xn-- name that reads as plain latin, or mixes alphabets: the two ways a domain is dressed up as another */
function disguised(site) {
    if (!site.includes('xn--'))
        return false;
    const shown = domainToUnicode(site);
    return !shown || readsAsLatin(shown) !== undefined || mixesScripts(shown);
}
export const approved = (s) => Boolean(s.approved_by);
