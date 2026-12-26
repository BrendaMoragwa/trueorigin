// site verdicts, in the same order as the package rules: what's wrong first, then what vouches for it.
// age only ever strengthens a verdict: .io, .sh and .rs publish no registration dates at all.
import { skeleton } from './domain.js';
import { sitePurl } from './purl.js';
import { q } from './sanitize.js';
// a doctored name on a domain younger than this is a phishing domain, not an old mirror
const NEW_SITE_DAYS = 180;
// an official homepage on a domain this young may have lapsed and been bought by someone else
const FRESH_DAYS = 30;
const UNCONFIRMED = "Can't confirm this is an official site. Only use it if you trust who runs it.";
const out = (verdict, strength, summary, evidence, canonical) => canonical ? { verdict, strength, canonical, summary, evidence } : { verdict, strength, summary, evidence };
const years = (days) => (days < 730 ? `${Math.round(days / 30)} months` : `${Math.floor(days / 365)} years`);
export function decideSite(f) {
    const ev = [];
    const shown = f.unicodeHost ?? f.host;
    const p = f.project;
    const matches = p?.sites.filter((s) => s.site === f.site) ?? [];
    const official = p?.sites[0];
    const officialSite = official?.site;
    const canonical = official && sitePurl(new URL(official.url).hostname);
    const age = f.ageDays;
    const young = age !== undefined && age < NEW_SITE_DAYS;
    if (f.resolves === false)
        ev.push({ check: 'dns', result: 'fail', detail: `${shown} has no DNS records` });
    if (f.registered === false)
        ev.push({ check: 'registration', result: 'fail', detail: `${f.site} isn't a registered domain` });
    else if (f.registeredAt && age !== undefined)
        ev.push(age < FRESH_DAYS
            ? { check: 'registration', result: 'warn', detail: `Domain registered ${age} days ago` }
            : { check: 'registration', result: 'info', detail: `Domain registered ${f.registeredAt.slice(0, 10)}` });
    else if (f.ageUnknown === 'tld')
        ev.push({ check: 'registration', result: 'info', detail: `.${f.site.split('.').pop()} domains publish no registration date, so the age is unknown` });
    if (f.readsAs)
        ev.push({ check: 'letters', result: 'fail', detail: `Uses letters from other alphabets that pass for latin ones: reads as ${f.readsAs}` });
    else if (f.mixedScripts)
        ev.push({ check: 'letters', result: 'warn', detail: 'Mixes latin letters with another alphabet in one name' });
    if (f.sharedHost)
        ev.push({ check: 'shared', result: 'info', detail: `${f.site} hosts pages for many projects` });
    if (f.forRejected)
        ev.push({ check: 'project', result: 'warn', detail: f.forRejected });
    if (p) {
        if (p.how === 'doctored' && !matches.length)
            ev.push({ check: 'lookalike', result: 'warn', detail: `Name looks like ${p.label}${p.popularity ? ` (${p.popularity})` : ''}` });
        for (const s of matches)
            ev.push({ check: 'listed', result: 'pass', detail: `${s.source} lists ${s.url}` });
        if (!matches.length)
            ev.push(p.sites.length
                ? { check: 'listed', result: 'info', detail: `${p.label} lists ${[...new Set(p.sites.map((s) => s.site))].join(', ')}, not ${f.site}` }
                : { check: 'listed', result: 'info', detail: `${p.label} doesn't list a website` });
    }
    if (f.resolves === false || f.registered === false) {
        // tensorflow.com: held by its owner for years, but with no dns there's still nothing to download from
        const gone = f.registered === false ? "This domain isn't registered." : f.registered ? 'This domain is registered, but has no DNS records, so nothing is served there.' : "This domain doesn't exist.";
        const guess = officialSite && !matches.length ? officialSite : undefined;
        return out('NOT_FOUND', 'strong', guess ? `${gone} Did you mean ${guess}?` : `${gone} It may be a made-up address.`, ev, guess && canonical);
    }
    if (f.readsAs) {
        const look = skeleton(f.readsAs);
        const target = p?.sites.find((s) => skeleton(s.site) === look);
        return target
            ? out('IMPERSONATION', 'strong', `Uses look-alike letters to pass as ${target.site}, the site of ${p.label}.`, ev, sitePurl(new URL(target.url).hostname))
            : out('SUSPICIOUS', 'moderate', `Uses letters from other alphabets that look like ${f.readsAs}.`, ev);
    }
    // browsers show these as xn-- for a reason: nobody mixes alphabets in one word by accident
    if (f.mixedScripts)
        return out('SUSPICIOUS', 'moderate', `Mixes latin letters with another alphabet, a common way to pass as a different site.`, ev);
    if (f.forRejected)
        return out('UNKNOWN', 'weak', `Nothing to compare against: ${f.forRejected}`, ev);
    if (f.sharedHost)
        return out('UNKNOWN', 'moderate', `${f.site} hosts pages for many projects, so the domain can't say who is behind this one.`, ev);
    if (matches.length && p) {
        if (age !== undefined && age < FRESH_DAYS)
            return out('UNKNOWN', 'moderate', `${p.label} lists this site, but the domain was registered ${age} days ago. If their old domain lapsed, someone else may own it now.`, ev);
        const sources = new Set(matches.map((s) => s.source)).size;
        return out('LIKELY_OFFICIAL', sources > 1 ? 'strong' : 'moderate', `Official site of ${p.label}.`, ev, canonical);
    }
    if (p && officialSite) {
        const real = `${p.label}'s official site is ${officialSite}`;
        if (p.how === 'asked')
            return out('SUSPICIOUS', young ? 'strong' : 'moderate', `Not a site ${p.label} lists. ${cap(real)}.`, ev, canonical);
        if (p.how === 'same')
            return young
                ? out('SUSPICIOUS', 'moderate', `New domain with the name of ${p.label}, whose official site is ${officialSite}.`, ev, canonical)
                : // two projects can share a name, so no "official source" pointing at the other one
                    out('UNKNOWN', 'weak', `Has the same name as ${p.label}, whose official site is ${officialSite}. ${UNCONFIRMED}`, ev);
        if (young)
            return out('IMPERSONATION', 'strong', `Looks like the site of ${p.label}, on a ${age}-day-old domain. ${cap(real)}.`, ev, canonical);
        if (age === undefined)
            return out('SUSPICIOUS', 'moderate', `Looks like the site of ${p.label}, but ${real}.`, ev, canonical);
        const old = `The domain is ${years(age)} old, so it may be an older site of theirs, or a long-running copy.`;
        return out('UNKNOWN', 'weak', `Name looks like ${p.label}, whose official site is ${officialSite}. ${old}`, ev, canonical);
    }
    if (p)
        return out('UNKNOWN', 'weak', `${p.label} doesn't list a website, so there's nothing to compare against. ${UNCONFIRMED}`, ev);
    // "nobody lists it" is only true if every lookup ran
    if (f.errors.length)
        return out('UNKNOWN', 'weak', `Couldn't finish working out which project ${q(f.site)} belongs to (see the warnings). Try again later, or name the project with --for.`, ev);
    if (age !== undefined && age < FRESH_DAYS)
        return out('SUSPICIOUS', 'weak', `Registered ${age} days ago, and no package or repo we know of lists it.`, ev);
    return out('UNKNOWN', 'weak', `No package or repo we know of lists ${q(f.site)} as its site. ${UNCONFIRMED}`, ev);
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
