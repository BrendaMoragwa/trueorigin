// verdicts for skills. two questions, answered apart: who made it (the verdict) and what reading
// it found (contents). a skill a company on the list published stays official even when it ships
// something we'd flag: that goes in the evidence. for everyone else a hidden or harmful part stops
// it, and that's reported as blocked, not as a fake: we don't know who made it. the one exception
// is a skill that matches one reported as malicious: that stops whoever published it.
import { KNOWN_BAD_RULE } from '../skills/known-bad.js';
import { answerFor, byRisk, isOfficial, risk, stops, worse } from './policy.js';
const MAX_EVIDENCE = 40;
// a community repo this starred is one people would imitate, so a changed copy of its skill
// elsewhere is suspicious. below it, a copy is as likely a fork as a fake
const ESTABLISHED_STARS = 1000;
const treeUrl = (repo, path) => `https://github.com/${repo}${path ? `/tree/HEAD/${path}` : ''}`;
const where = (f) => `${f.file}${f.line ? `, line ${f.line}` : ''}${f.more ? `, and ${f.more} more place${f.more > 1 ? 's' : ''}` : ''}`;
export function decideSkill(subject, f) {
    const what = f.repo ? `github.com/${f.repo.owner}/${f.repo.repo}` : 'this folder';
    if (!f.exists) {
        const detail = f.repo ? `${what}${f.ref ? ` at ${f.ref}` : ''} doesn't exist, or is private` : `${subject.name} doesn't exist`;
        return { verdict: 'NOT_FOUND', strength: 'strong', summary: `Skill does not exist: ${detail}.`, evidence: [{ check: 'source', result: 'fail', detail }] };
    }
    if (f.unreadable)
        return notRead(f.unreadable, what);
    if (f.missing) {
        const detail = `${what} has no skill named "${f.missing.replace(/[^\w./@-]/g, '?').slice(0, 80)}"`;
        return { verdict: 'NOT_FOUND', strength: 'strong', summary: `${detail}. It may be a made-up name.`, evidence: [{ check: 'source', result: 'fail', detail }] };
    }
    // a marketplace with only hooks and servers in its plugins is still a marketplace
    if (!f.skills.length && f.marketplace)
        return marketplace(f, what, undefined);
    if (!f.skills.length) {
        return { verdict: 'NOT_FOUND', strength: 'strong', summary: `${what} has no skills in it (no SKILL.md).`, evidence: [{ check: 'source', result: 'fail', detail: 'No SKILL.md found' }] };
    }
    // two folders can hold skills of the same name: then the folder tells them apart
    const names = new Map();
    for (const r of f.skills)
        names.set(r.name, (names.get(r.name) ?? 0) + 1);
    const each = f.skills.map((r) => ({ ...decideOne(r, !f.repo), ...(r.digest && { digest: r.digest }), ...((names.get(r.name) ?? 0) > 1 && r.path && { name: r.path }) }));
    const worst = each.reduce((a, b) => (risk(b) > risk(a) ? b : a));
    const many = each.length > 1;
    const unread = each.filter((d) => d.contents === 'unread');
    const evidence = [];
    if (f.commit)
        evidence.push({ check: 'source', result: 'info', detail: `Checked commit ${f.commit}` });
    // in a repo of many, a skill we can't place and found nothing in gets one shared line, not three of its own
    const quiet = (d) => many && d !== worst && d.verdict === 'UNKNOWN' && d.contents === 'clear' && d.evidence.every((e) => e.result === 'info');
    const shown = each.filter((d) => d !== worst && !quiet(d)).sort(byRisk);
    for (const d of [worst, ...shown])
        for (const e of d.evidence)
            evidence.push(many ? { ...e, detail: `${d.name}: ${e.detail}` } : e);
    const rest = each.filter(quiet).map((d) => d.name);
    if (rest.length)
        evidence.push({ check: 'contents', result: 'info', detail: `Nothing flagged in ${rest.length} other${rest.length === 1 ? '' : 's'}, from no publisher on the list: ${rest.slice(0, 8).join(', ')}${rest.length > 8 ? ` and ${rest.length - 8} more` : ''}` });
    // unread skills have no lines of their own: there can be thousands, all for the one reason.
    // naming one skill helps in a repo of many: then only its files are kept
    const nameOne = many && f.repo ? 'Name the skill you want and only that one is read.' : '';
    if (unread.length) {
        const count = many ? `${num(unread.length)} of the ${num(each.length)} skills were not read` : 'This skill was not read';
        evidence.push({ check: 'lookup', result: 'fail', detail: `${count}: ${unread[0].why}. ${nameOne}`.trim().replace(/\.$/, '') });
    }
    for (const e of f.errors)
        evidence.push({ check: 'lookup', result: 'warn', detail: e });
    const counted = unread.length ? `${num(each.length - unread.length)} of ${num(each.length)} skills checked` : `${each.length} skills checked`;
    let summary = many ? `${counted}. ${tally(each)}. ${isOfficial(worst.verdict) ? '' : `${worst.name}: `}${worst.summary}`.replace(/\s+/g, ' ') : worst.summary;
    if (worst.contents === 'unread' && nameOne)
        summary += ` ${nameOne}`;
    const out = { verdict: worst.verdict, strength: worst.strength, summary, evidence: cap(evidence), contents: each.map((d) => d.contents).reduce(worse) };
    if (worst.canonical)
        out.canonical = worst.canonical;
    if (f.commit)
        out.commit = f.commit;
    // listed even when there's one: the row carries the skill's fingerprint
    out.skills = each.sort(byRisk).map(row);
    // a fake or an unreviewable skill inside stops a marketplace like it stops a skills repo. short of
    // that, the question about a marketplace is who publishes it, not who wrote each skill it carries
    return f.marketplace && !stops(out) ? marketplace(f, what, out) : out;
}
/**
 * a plugin marketplace that nothing in it stops: the answer is who publishes the repo, by the same
 * list and the same rule as a skills repo (a star count vouches for nobody). `read` is the verdict on
 * its skills, when it has any. what its plugins' hooks and servers do is not read, and it says so
 */
function marketplace(f, what, read) {
    const src = f.marketplace?.source;
    const n = f.skills.length;
    const found = !read ? 'It has no skills to read.' : `Nothing hidden or harmful was found in its ${n === 1 ? 'skill' : `${num(n)} skills`}${read.contents === 'warnings' ? ', though some carry warnings' : ''}.`;
    const gap = 'What its plugins run (hooks, MCP servers) was not read.';
    const ev = [];
    const done = (verdict, strength, who) => ({
        verdict,
        strength,
        contents: read?.contents ?? 'clear',
        summary: `${who} ${found} ${gap}`,
        evidence: cap([...ev, ...(read?.evidence ?? []), { check: 'contents', result: 'info', detail: 'Hooks and MCP servers set up by its plugins were not read' }]),
        ...(read?.commit && { commit: read.commit }),
        ...(read?.skills && { skills: read.skills }),
    });
    // not the same as "not on the list": nobody looked
    if (!src && f.marketplace?.unchecked)
        return done('UNKNOWN', 'weak', `Can't confirm who publishes this plugin marketplace: ${noList(f.marketplace.unchecked)}`);
    const aside = f.marketplace?.offBranch;
    if (aside) {
        // a plugin's hooks and servers have no fingerprint in the index, so there's no known version to match
        ev.push({ check: 'source', result: 'warn', detail: `${aside.repo} is on the list, but this isn't its default branch. GitHub also serves pull requests and commits from forks under a repo's address` });
        return done('UNKNOWN', 'weak', `Can't confirm this is ${aside.company}'s plugin marketplace. It was asked for by branch, tag or commit, and only the default branch of ${aside.repo} is known to be theirs. Add it without one.`);
    }
    if (!src) {
        ev.push({ check: 'source', result: 'info', detail: `${what} is not on the list of publishers` });
        return done('UNKNOWN', 'weak', "Can't confirm who publishes this plugin marketplace. It isn't from a publisher on the list, which doesn't mean it's fake.");
    }
    if (src.kind === 'community') {
        ev.push({ check: 'source', result: 'info', detail: `${src.repo}, ${describe(src.community)}. No company or directory vouches for it` });
        return done('UNKNOWN', 'moderate', `A plugin marketplace from ${src.repo}, ${describe(src.community)}. Nobody vouches for it, so who's behind it can't be confirmed.`);
    }
    ev.push(...backing(src.proof, src.repo));
    if (src.kind === 'directory')
        return done('LIKELY_OFFICIAL', 'moderate', `${src.company}'s plugins, as listed in the plugin directory ${src.proof.directory} (one-way proof).`);
    return proven(src.proof) ? done('VERIFIED_OFFICIAL', 'strong', `Official ${src.company} plugin marketplace.`) : done('LIKELY_OFFICIAL', 'moderate', `Official ${src.company} plugin marketplace (one-way proof).`);
}
/** the source is there and none of it was read. not a fake, not fine: nothing is known */
function notRead(cause, repo) {
    const what = 'This skill was not read, so nothing is known about it';
    const [why, next, detail] = cause.why === 'host'
        ? [`It is on ${cause.host}, and skills can only be read from GitHub and from folders on this machine`, 'If the author also has it on GitHub, install it from there so it can be checked', `Nothing was downloaded from ${cause.host}`]
        : [`${repo} is too big to download`, 'Clone it yourself and check the folder, with skill:./folder', `${repo} is over the download limit`];
    return { verdict: 'UNKNOWN', strength: 'weak', contents: 'unread', summary: `${what}. ${why}. ${next}.`, parts: { what, why, next }, evidence: [{ check: 'source', result: 'fail', detail }] };
}
function row(d) {
    return { name: d.name, verdict: d.verdict, contents: d.contents, why: d.why, ...(d.canonical && { canonical: d.canonical }), ...(d.digest && { digest: d.digest }) };
}
// worst first
const TALLY = ['NOT OFFICIAL', 'BLOCKED', 'NOT CHECKED', "CAN'T CONFIRM", 'OFFICIAL'];
function tally(each) {
    const counts = new Map();
    for (const d of each)
        counts.set(answerFor(d), (counts.get(answerFor(d)) ?? 0) + 1);
    return TALLY.filter((a) => counts.has(a))
        .map((a) => `${num(counts.get(a))} ${a.toLowerCase()}`)
        .join(', ');
}
function cap(ev) {
    return ev.length <= MAX_EVIDENCE ? ev : [...ev.slice(0, MAX_EVIDENCE - 1), { check: 'source', result: 'info', detail: `${ev.length - MAX_EVIDENCE + 1} more lines (use --json for all)` }];
}
/**
 * `local`: a folder on disk. "not official" says someone is handing out a fake, and a folder has no
 * one handing it out that we can see: it may be the company's own app, the user's edits, or tampering
 */
function decideOne(r, local) {
    const ev = [];
    const of = (kind) => r.findings.filter((x) => x.kind === kind);
    const [hidden, harmful, concerns, notes] = [of('hidden'), of('harmful'), of('concern'), of('note')];
    const flags = [...hidden, ...harmful, ...concerns];
    const o = r.origin;
    const reported = r.findings.find((x) => x.rule === KNOWN_BAD_RULE);
    // what stops a skill from someone we can't vouch for, whoever it turns out to be. a match with a
    // reported skill stops it even from a company: `always`
    const stop = reported
        ? { summary: `${reported.what}.`, why: lower(reported.what), always: true }
        : hidden.length
            ? { summary: `Part of this skill is hidden, so nobody can review it. ${hidden[0].what}.`, why: lower(hidden[0].what), always: false }
            : harmful.length
                ? { summary: `This skill does something harmful. ${harmful[0].what}.`, why: lower(harmful[0].what), always: false }
                : // the 2026-12 leaderboard campaign: run my script on install, and the script loads code I bundled
                    concerns.some((x) => x.rule === 'says-on_install') && r.bundled.length
                        ? { summary: 'It asks to run a script as soon as it is installed, and ships its own packages for that script to load.', why: 'runs a script on install that loads packages it ships', always: false }
                        : undefined;
    // `why` is the few words a table row shows for who made it. "" when there's nothing to say about that
    const done = (verdict, strength, summary, why, canonical) => {
        // only a company checked two ways (or one way, on the list) is taken at its word about what it ships.
        // a directory listing or a star count isn't that
        const vouched = isOfficial(verdict) && kindOf(o) === 'company';
        const blocked = stop && (!vouched || stop.always) ? stop : undefined;
        // what was found inside always shows, after the reason for the verdict
        for (const x of [...hidden, ...harmful])
            ev.push({ check: x.kind === 'hidden' ? 'hidden' : 'behavior', result: blocked ? 'fail' : 'warn', detail: `${x.what} (${where(x)})` });
        for (const x of concerns)
            ev.push({ check: 'contents', result: 'warn', detail: `${x.what} (${where(x)})` });
        for (const x of notes)
            ev.push({ check: 'format', result: 'info', detail: `${x.what} (${where(x)})` });
        if (r.unread)
            ev.push({ check: 'contents', result: 'warn', detail: `Not read in full: ${r.unread}` });
        ev.push({ check: 'contents', result: 'info', detail: `${r.files} file${r.files === 1 ? '' : 's'}, ${r.scripts} script${r.scripts === 1 ? '' : 's'}${r.bundled.length ? `, ships its own ${r.bundled.slice(0, 4).join(', ')}` : ''}` });
        const warned = flags.length ? `warning: ${lower(flags[0].what)}${flags.length > 1 ? ` (and ${flags.length - 1} more)` : ''}` : '';
        if (blocked) {
            // who made it is still the headline when there's something to say about that. with no one to name, the block is the whole answer
            const named = verdict !== 'UNKNOWN';
            return { name: r.name, verdict, strength: 'strong', contents: 'blocked', summary: named ? `${summary} ${blocked.summary}` : blocked.summary, why: named && why ? `${why}, ${blocked.why}` : blocked.why, evidence: ev, ...(canonical && { canonical }) };
        }
        if (verdict === 'UNKNOWN')
            summary += flags.length ? ` Nothing hidden or harmful was found in it, but there ${flags.length === 1 ? 'is a warning' : `are ${flags.length} warnings`}: ${lower(flags[0].what)}.` : ' Nothing hidden or harmful was found in it.';
        const contents = flags.length || r.unread ? 'warnings' : 'clear';
        return { name: r.name, verdict, strength, contents, summary, why: [why, warned].filter(Boolean).join(', ') || 'nothing flagged', evidence: ev, ...(canonical && { canonical }) };
    };
    // half a skill can't be compared with anything, unless the half we have matches a reported one.
    // from a company's own repo we still know who made it
    if (r.unread && !reported && o.match !== 'source') {
        return { name: r.name, verdict: 'UNKNOWN', strength: 'weak', contents: 'unread', summary: `This skill was not read, so nothing is known about it: ${r.unread}.`, why: r.unread, evidence: [] };
    }
    switch (o.match) {
        case 'source': {
            if (o.kind === 'community') {
                ev.push({ check: 'source', result: 'info', detail: `Downloaded from ${o.repo}, ${describe(o.community)}. No company or directory vouches for it` });
                noteVersion(ev, o.version, o.company, o.date);
                return done('UNKNOWN', 'moderate', `From ${o.repo}, ${describe(o.community)}. Nobody vouches for it, so who's behind it can't be confirmed.`, `from ${o.repo}, nobody vouches for it`);
            }
            ev.push({ check: 'source', result: 'pass', detail: o.kind === 'company' ? `Downloaded from ${o.repo}, ${o.company}'s official skills repo` : `Downloaded from ${o.repo}, which ${o.proof.directory} lists as ${o.company}'s` }, ...backing(o.proof, o.repo));
            noteVersion(ev, o.version, o.company, o.date);
            if (o.retired) {
                ev.push({ check: 'source', result: 'warn', detail: `${o.company} has retired this repo${o.newer.length ? `, newer skills are in ${o.newer.join(' or ')}` : ''}` });
                return done('LIKELY_OFFICIAL', 'moderate', `Official, from ${o.company}, but from a repo they've retired.`, `official, from a repo ${o.company} retired`, o.newer[0] && treeUrl(o.newer[0], ''));
            }
            if (o.kind === 'directory')
                return done('LIKELY_OFFICIAL', 'moderate', `${o.company}'s skill, as listed in the plugin directory ${o.proof.directory} (one-way proof).`, `${o.company}'s, listed in ${o.proof.directory}`);
            return proven(o.proof) ? done('VERIFIED_OFFICIAL', 'strong', `Official ${o.company} skill.`, `official ${o.company} skill`) : done('LIKELY_OFFICIAL', 'moderate', `Official ${o.company} skill (one-way proof).`, `official ${o.company} skill, one-way proof`);
        }
        case 'exact': {
            const at = `${o.repo}${o.path ? `/${o.path}` : ''}`;
            const older = o.version === 'older' ? ', an older version' : '';
            if (o.kind === 'community') {
                ev.push({ check: 'fingerprint', result: 'info', detail: `Every file matches the version in ${at} (${o.date}), ${describe(o.community)}` });
                noteVersion(ev, o.version, o.company, o.date);
                return done('UNKNOWN', 'moderate', `Same files as the skill in ${o.repo}${older}, a repo nobody vouches for.`, `same files as the skill in ${o.repo}${older ? ', older version' : ''}`, treeUrl(o.repo, o.path));
            }
            ev.push({ check: 'fingerprint', result: 'pass', detail: `Every file matches ${o.company}'s version in ${at} (${o.date})` }, ...backing(o.proof, o.repo));
            noteVersion(ev, o.version, o.company, o.date);
            if (o.version === 'removed')
                return done('UNKNOWN', 'moderate', `Matches a skill ${o.company} published and has since removed.`, `a skill ${o.company} has removed`, treeUrl(o.repo, ''));
            if (o.kind === 'directory')
                return done('LIKELY_OFFICIAL', 'moderate', `Same files as ${o.company}'s skill${older}, as listed in the plugin directory ${o.proof.directory}.`, `same files as ${o.company}'s skill${older ? ', older version' : ''}, listed in ${o.proof.directory}`, treeUrl(o.repo, o.path));
            const strong = proven(o.proof) && o.version === 'current';
            return done(strong ? 'VERIFIED_OFFICIAL' : 'LIKELY_OFFICIAL', strong ? 'strong' : 'moderate', `Same files as ${o.company}'s official skill${older}.`, `same files as ${o.company}'s skill${older ? ', older version' : ''}`, treeUrl(o.repo, o.path));
        }
        case 'site':
            ev.push({ check: 'fingerprint', result: 'pass', detail: `Matches the fingerprint ${o.host} publishes for this skill` });
            // the company's own site is saying it, so there is no second party to ask
            return done('VERIFIED_OFFICIAL', 'strong', `Same file as ${o.company}'s official skill.`, `matches the fingerprint ${o.host} publishes`);
        default:
            break;
    }
    switch (o.match) {
        case 'changed': {
            const at = `${o.repo}${o.path ? `/${o.path}` : ''}`;
            const whose = o.kind === 'community' ? `the skill in ${at}` : `${o.company}'s skill in ${at}`;
            ev.push({ check: 'fingerprint', result: local ? 'warn' : 'fail', detail: `Close to ${whose}, but doesn't match any version ${o.kind === 'community' ? 'that repo' : 'they'} published${o.community ? ` (${describe(o.community)})` : ''}` });
            for (const [label, list] of [['Changed', o.changed], ['Added', o.added], ['Missing', o.missing]]) {
                if (list.length)
                    ev.push({ check: 'fingerprint', result: 'warn', detail: `${label}: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}` });
            }
            const home = treeUrl(o.repo, o.path);
            if (o.kind === 'community') {
                if (local)
                    return done('UNKNOWN', 'moderate', `Close to the skill in ${o.repo}, but not a version it published. Fine if you edited it; if not, get it from ${o.repo}.`, `edited copy of the skill in ${o.repo}`, home);
                // a well-known repo's skill is worth imitating. a small repo's copy is as likely a fork
                if (o.community && o.community.stars >= ESTABLISHED_STARS)
                    return done('SUSPICIOUS', 'moderate', `Not from ${o.repo}, where this skill lives: it's a changed copy. If you want that skill, get it from ${o.repo}.`, `changed copy of the skill in ${o.repo}`, home);
                return done('UNKNOWN', 'moderate', `A changed copy of the skill in ${o.repo}. That repo is small, so this may be a fork. If you want the original, get it from ${o.repo}.`, `changed copy of the skill in ${o.repo}`, home);
            }
            if (local)
                return done('UNKNOWN', 'moderate', `Close to ${o.company}'s skill, but not a version they published. Fine if it came from ${o.company}'s own app or you edited it; if not, use the official one.`, `edited copy of ${o.company}'s skill`, home);
            return done('IMPERSONATION', o.kind === 'directory' ? 'moderate' : 'strong', `Not the official version. It's a changed copy of ${o.company}'s skill.`, `changed copy of ${o.company}'s skill`, home);
        }
        case 'claims':
            ev.push({ check: 'fingerprint', result: local ? 'warn' : 'fail', detail: `It says it's from ${o.company}, but matches nothing ${o.company} published` });
            if (local)
                return done('UNKNOWN', 'weak', `Says it's from ${o.company}, but isn't one of the skills they publish. Only trust that if you know where it came from.`, `says it's ${o.company}'s, matches nothing they published`, o.repo && treeUrl(o.repo, ''));
            return done('IMPERSONATION', 'moderate', `Claims to be from ${o.company}, but isn't one of their skills.`, `claims to be ${o.company}'s, matches nothing they published`, o.repo && treeUrl(o.repo, ''));
        case 'vendored':
            ev.push({ check: 'source', result: 'info', detail: `${o.company} distributes it in ${o.repo}, but the plugin it's part of names ${o.by} as the author` });
            return done('UNKNOWN', 'weak', `It's in ${o.company}'s repo, but written by ${o.by}, so it isn't ${o.company}'s own skill. Only use it if you trust the author.`, `in ${o.company}'s repo, written by ${o.by}`);
        case 'unlisted-ref':
            ev.push({ check: 'source', result: 'warn', detail: `Not a version we know in ${o.repo}, and not taken from its default branch. GitHub also serves pull requests and commits from forks under a repo's address` });
            return done('UNKNOWN', 'weak', `Can't confirm this version is ${o.company}'s. It isn't in the history of ${o.repo}, and GitHub serves other people's pull requests and forks under the same address. Use the current version, without a branch, tag or commit.`, `not a version in ${o.company}'s history`, treeUrl(o.repo, ''));
        case 'unchecked':
            ev.push({ check: 'fingerprint', result: 'warn', detail: `Not compared with official skills: ${o.reason}` });
            return done('UNKNOWN', 'weak', `This skill couldn't be compared with the list of official and reported skills: ${noList(o)}`, `not compared: ${o.reason}`);
        case 'none':
            ev.push({ check: 'fingerprint', result: 'info', detail: "Doesn't match any skill from a company on the list" });
            if (o.sameNameAs)
                ev.push({ check: 'fingerprint', result: 'warn', detail: `Shares a name with ${o.sameNameAs.company}'s skill in ${o.sameNameAs.repo}, but the contents are different` });
            return done('UNKNOWN', 'weak', "Can't confirm who made this skill. It isn't from a publisher on the list, which doesn't mean it's fake.", o.sameNameAs ? `same name as ${o.sameNameAs.company}'s skill, different files` : '');
        default:
            return unreachable(o);
    }
}
const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const num = (n) => n.toLocaleString('en-US');
/** the kind of source behind an origin. a site fingerprint is the company's own word */
// a failed download usually works the next time
const noList = (n) => `${n.reason}. ${n.fix ?? 'Try again in a minute.'}`;
function kindOf(o) {
    if (o.match === 'site' || o.match === 'claims' || o.match === 'vendored' || o.match === 'unlisted-ref')
        return 'company';
    return 'kind' in o ? o.kind : undefined;
}
/** "a skills repo on GitHub since 2025-03-04 with 2,300 stars" */
const describe = (c) => (c ? `a skills repo on GitHub since ${c.since} with ${num(c.stars)} star${c.stars === 1 ? '' : 's'}` : 'a repo nobody vouches for');
/** both machine checks agree, or a maintainer vouched for the one that holds (docs/adr/0004) */
const proven = (p) => Boolean(p.approved || (p.site && p.org));
/** why the repo counts as the publisher's. the domains are the part that was checked, so they're named */
function backing(p, repo) {
    const owner = repo.slice(0, repo.indexOf('/'));
    const ev = [];
    if (p.site)
        ev.push({ check: 'source', result: 'pass', detail: `${p.site} names ${repo}${p.unread ? ` (the page could not be read since ${p.unread})` : ''}` });
    if (p.org)
        ev.push({ check: 'source', result: 'pass', detail: `${owner} is a GitHub organization verified for ${p.org}` });
    if (p.directory)
        ev.push({ check: 'source', result: 'pass', detail: `${p.directory} lists ${repo}` });
    // only worth a line when it's what settles it
    if (p.approved && !(p.site && p.org))
        ev.push({ check: 'source', result: 'pass', detail: 'Approved by a trueorigin maintainer' });
    if (!proven(p)) {
        const gap = p.directory ? "a directory's listing, not the publisher's own site or a verified organization" : p.site ? `${owner} is not a GitHub organization verified for the company's site` : `the company's site does not name ${repo}`;
        ev.push({ check: 'source', result: 'info', detail: `One-way proof: ${gap}` });
    }
    return ev;
}
function noteVersion(ev, version, company, date) {
    if (version === 'older')
        ev.push({ check: 'fingerprint', result: 'warn', detail: `An older version, from ${date}. ${company} has changed it since` });
    if (version === 'removed')
        ev.push({ check: 'fingerprint', result: 'warn', detail: `${company} has since removed this skill` });
    if (version === 'unindexed')
        ev.push({ check: 'fingerprint', result: 'info', detail: 'Newer than the fingerprints we have, which are rebuilt every night' });
}
function unreachable(x) {
    throw new Error(`unhandled skill origin ${JSON.stringify(x)}`);
}
