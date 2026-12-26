// verdict rules. order matters: negative signals are checked before positive ones,
// otherwise a self-consistent typosquat would pass as official.
import { fmtCount, fmtDownloads, isQuiet, perWeek } from './popularity.js';
import { githubPurl, packagePurl, REGISTRY_LABEL } from './purl.js';
import { repoDisplay, sameRepo } from './repo.js';
import { q } from './sanitize.js';
import { decideSite } from './site-rules.js';
// downloads per week; below this popularity doesn't tell us much
const WIDELY_USED = 100_000;
const PERIOD_WORD = { week: 'in the last week', month: 'in the last month', quarter: 'in the last 90 days', total: 'in total' };
// repos in languages we don't have a registry for (go, c, ...) can still be judged by track record.
// stars can be bought, but not thousands of them on a repo that's been around for years.
const ESTABLISHED_STARS = 5000;
const ESTABLISHED_DAYS = 365;
// younger than this and barely used = brand new (see the rule in decidePackage)
const NEW_DAYS = 30;
const UNCONFIRMED = "Can't confirm this is the official source. Only use it if you trust the author.";
const ago = (days) => (days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);
export function decide(subject, facts) {
    if (facts.kind === 'site')
        return decideSite(facts);
    return facts.kind === 'package' ? decidePackage(subject, facts) : decideRepo(facts);
}
const out = (verdict, strength, summary, evidence, canonical) => canonical ? { verdict, strength, canonical, summary, evidence } : { verdict, strength, summary, evidence };
function decidePackage(subject, f) {
    const ev = [];
    const name = q(subject.name);
    const reg = REGISTRY_LABEL[f.registry];
    const purl = (n) => packagePurl(f.registry, n);
    const look = f.lookalike;
    const lookPurl = look && purl(look.name);
    const addLookEv = () => {
        if (!look)
            return;
        if (look.successor) {
            ev.push({ check: 'lookalike', result: 'info', detail: `Came before ${q(look.name)} (${fmtDownloads(look.downloads)}), the name most projects use now` });
            return;
        }
        const age = look.subjectAgeDays === undefined ? '' : `, and this package is only ${look.subjectAgeDays} days old`;
        ev.push({ check: 'lookalike', result: 'warn', detail: `Name is close to popular package ${q(look.name)} (${fmtDownloads(look.downloads)})${age}` });
    };
    if (!f.exists) {
        ev.push({ check: 'registry', result: 'fail', detail: `${name} is not published on ${reg}` });
        if (f.removed)
            ev.push({ check: 'removed', result: 'fail', detail: `${reg} took down a package with this name (usually done for malware)` });
        addLookEv();
        const gone = f.removed ? `Package was taken down by ${reg}.` : `Package does not exist on ${reg}.`;
        return look
            ? out('NOT_FOUND', 'strong', `${gone} Did you mean ${q(look.name)}?`, ev, lookPurl)
            : out('NOT_FOUND', 'strong', f.removed ? gone : `${gone} It may be a made-up name.`, ev);
    }
    if (f.securityHolder) {
        ev.push({ check: 'registry', result: 'fail', detail: 'npm removed this package for security reasons; only a placeholder remains' });
        addLookEv();
        return look
            ? out('SUSPICIOUS', 'strong', `Removed by npm as malicious. Did you mean ${q(look.name)}?`, ev, lookPurl)
            : out('SUSPICIOUS', 'strong', 'Removed by npm for security reasons.', ev);
    }
    if (f.missingVersion) {
        const latest = f.version ? ` The latest is ${q(f.version)}.` : '';
        ev.push({ check: 'version', result: 'fail', detail: `${reg} has no version ${q(f.missingVersion)} of ${name}` });
        return out('NOT_FOUND', 'strong', `Version ${q(f.missingVersion)} of ${name} doesn't exist.${latest}`, ev, purl(subject.name));
    }
    ev.push({ check: 'registry', result: 'pass', detail: `Published on ${reg}${f.version ? ` (version ${q(f.version)})` : ''}` });
    if (f.downloads)
        ev.push({ check: 'popularity', result: 'info', detail: `${fmtCount(f.downloads.count)} downloads ${PERIOD_WORD[f.downloads.period]}` });
    if (f.ownerVerified)
        ev.push({ check: 'owner', result: 'pass', detail: `Name prefix is reserved for its verified owner on ${reg}` });
    if (f.deprecated)
        ev.push({ check: 'deprecated', result: 'warn', detail: 'This version is deprecated' });
    const age = f.ageDays;
    const brandNew = age !== undefined && age < NEW_DAYS && isQuiet(f.downloads);
    if (f.firstPublished && age !== undefined)
        ev.push(brandNew ? { check: 'age', result: 'warn', detail: `First published ${ago(age)}` } : { check: 'age', result: 'info', detail: `First published ${f.firstPublished.slice(0, 10)}` });
    // `verified` comes from deps.dev checking the sigstore bundle
    const signed = f.provenance.filter((p) => p.verified && p.repo);
    const repo = f.declaredRepo ?? signed[0]?.repo;
    const provMatch = signed.some((p) => sameRepo(p.repo, repo));
    // some orgs sign releases from a separate repo (litellm uses berriai/project-releaser). same owner is fine.
    const provOwner = !provMatch && signed.find((p) => repo && p.repo?.owner === repo.owner);
    const provConflict = !!f.declaredRepo && signed.length > 0 && !provMatch && !provOwner;
    if (f.declaredRepo)
        ev.push({ check: 'declared-repo', result: 'info', detail: `${reg} lists source ${repoDisplay(f.declaredRepo)}` });
    else if (f.declaredRepoRaw)
        ev.push({ check: 'declared-repo', result: 'warn', detail: `Source is not a GitHub repo: ${q(f.declaredRepoRaw)}` });
    else
        ev.push({ check: 'declared-repo', result: 'warn', detail: 'No source repository declared' });
    if (provMatch && repo)
        ev.push({ check: 'provenance', result: 'pass', detail: `Signed build provenance ties this version to ${repoDisplay(repo)}` });
    else if (provOwner)
        ev.push({ check: 'provenance', result: 'pass', detail: `Signed build came from ${repoDisplay(provOwner.repo)}, under the same owner` });
    else if (provConflict)
        ev.push({ check: 'provenance', result: 'fail', detail: `Signed build came from ${repoDisplay(signed[0].repo)}, not the declared repo` });
    else if (f.provenanceClaimed)
        ev.push({ check: 'provenance', result: 'info', detail: 'Provenance published but not yet independently verified' });
    else
        ev.push({ check: 'provenance', result: 'info', detail: 'No signed build provenance' });
    const b = f.backlink;
    // monorepos publish several packages from one repo (regex and regex-syntax, undici and undici-types).
    // shared owners, or a build signed from that repo, makes this a sibling rather than a borrower.
    const sibling = b.status === 'mismatch' && b.confirmed && (b.sameOwner === true || provMatch);
    const borrowed = b.status === 'mismatch' && b.confirmed && !sibling;
    const linked = b.status === 'match' || sibling;
    if (b.status === 'match')
        ev.push({ check: 'backlink', result: 'pass', detail: `Source repo's ${b.file ?? f.manifest} names ${name}` });
    else if (sibling)
        ev.push({ check: 'backlink', result: 'pass', detail: `Lives in the repo of ${reg} ${q(b.claimedName)}, ${b.sameOwner ? 'published by the same owners' : 'and its signed build comes from there'}` });
    else if (b.status === 'mismatch')
        ev.push({
            check: 'backlink',
            result: b.confirmed ? 'fail' : 'warn',
            detail: b.confirmed
                ? `Source repo belongs to ${q(b.claimedName)}, and ${reg} ${q(b.claimedName)} confirms that repo${b.sameOwner === false ? ', but has different owners' : ''}`
                : `Source repo's ${f.manifest} names ${q(b.claimedName)}, not ${name}`,
        });
    else if (b.status === 'inconclusive')
        ev.push({ check: 'backlink', result: 'info', detail: b.reason });
    addLookEv();
    if (borrowed)
        return out('IMPERSONATION', b.sameOwner === false ? 'strong' : 'moderate', `Claims the source repo of ${q(b.claimedName)}. Use ${q(b.claimedName)} instead.`, ev, purl(b.claimedName));
    if (provConflict)
        return f.provenanceUnresolved
            ? out('UNKNOWN', 'weak', "The signed build names a different repo, and GitHub couldn't be asked whether it's the same one renamed. Try again later.", ev)
            : out('SUSPICIOUS', 'moderate', 'Declared source and signed build source disagree.', ev);
    if (look?.successor)
        return out('UNKNOWN', 'moderate', `An older package that came before ${q(look.name)}. Use ${q(look.name)} unless you need this one.`, ev, lookPurl);
    if (look)
        return out('SUSPICIOUS', linked ? 'moderate' : 'strong', `Possible typosquat of ${q(look.name)}.`, ev, lookPurl);
    // a brand-new upload shows a placeholder for a few minutes. typosquat checks above still apply.
    if (f.staging) {
        ev.push({ check: 'registry', result: 'info', detail: 'npm is still processing this package (only a placeholder version is visible)' });
        return out('UNKNOWN', 'weak', 'npm is still processing this package. Check again in a few minutes.', ev);
    }
    // a typosquat usually has its own matching repo and even its own signed builds, so nothing
    // below this line means much if the typo check didn't run
    if (f.lookalikeUnchecked) {
        ev.push({ check: 'lookalike', result: 'warn', detail: 'The typo check could not run' });
        return out('UNKNOWN', 'weak', "The typo check couldn't run, so this can't be confirmed right now. Try again later.", ev);
    }
    if (f.ageUnchecked) {
        ev.push({ check: 'age', result: 'warn', detail: 'Could not check when this package was first published' });
        return out('UNKNOWN', 'weak', "Couldn't check how new this package is, so it can't be confirmed right now. Try again later.", ev);
    }
    // made-up names get exploited like this: an AI suggests a package that doesn't exist, and someone
    // registers it. a matching repo, even a signed build, is cheap to set up for a name that new.
    // a reserved prefix can't be squatted, however new the name is
    if (brandNew && !f.ownerVerified) {
        const checksOut = provMatch || !!provOwner || linked;
        return checksOut
            ? out('UNKNOWN', 'weak', `Brand new (first published ${ago(age)}) and barely used. Its source checks out, but a name this new can't be confirmed yet. Make sure it's the package you meant.`, ev)
            : out('SUSPICIOUS', 'moderate', `Brand new (first published ${ago(age)}), barely used, and no source repo backs it up. Made-up package names get registered like this. Make sure it's the package you meant.`, ev);
    }
    // a repo that names some other package, without vouching for this one, is usually a monorepo root
    const unvouched = b.status === 'mismatch' && !sibling;
    if (provMatch && !unvouched)
        return out('VERIFIED_OFFICIAL', linked ? 'strong' : 'moderate', `Signed build and source repo confirm this is the official ${name}.`, ev);
    if (provOwner && linked)
        return out('VERIFIED_OFFICIAL', 'moderate', `Signed build and source repo confirm this is the official ${name}.`, ev);
    if (f.ownerVerified && !unvouched)
        return out('LIKELY_OFFICIAL', 'strong', `Published under a name prefix ${reg} has verified for its owner.`, ev);
    if (sibling)
        return out('LIKELY_OFFICIAL', 'moderate', `Part of the ${q(b.claimedName)} project: same source repo, same owners.`, ev);
    if (linked || provMatch)
        return out('LIKELY_OFFICIAL', 'moderate', 'Package and source repo point to each other.', ev);
    if (f.downloads && perWeek(f.downloads) >= WIDELY_USED)
        return out('LIKELY_OFFICIAL', 'weak', 'Widely used package. Its source repo could not be double-checked.', ev);
    return out('UNKNOWN', 'weak', UNCONFIRMED, ev);
}
function decideRepo(f) {
    const ev = [];
    if (!f.exists || !f.repo)
        return out('NOT_FOUND', 'strong', 'Repository does not exist or is private.', [{ check: 'repo', result: 'fail', detail: 'Repository not found' }]);
    const here = f.repo;
    ev.push({ check: 'repo', result: 'pass', detail: `${repoDisplay(here)}${f.stars !== undefined ? `, ${fmtCount(f.stars)} stars` : ''}${f.createdAt ? `, created ${f.createdAt.slice(0, 10)}` : ''}` });
    if (f.renamedFrom)
        ev.push({ check: 'renamed', result: 'info', detail: `Moved from ${repoDisplay(f.renamedFrom)}` });
    if (f.archived)
        ev.push({ check: 'archived', result: 'warn', detail: 'Repository is archived (no longer maintained)' });
    if (f.orgVerified)
        ev.push({ check: 'owner', result: 'pass', detail: 'Owner is a GitHub-verified organization' });
    const id = f.identity;
    const idReg = id && REGISTRY_LABEL[id.registry];
    const t = f.takeover;
    // after a takeover the registry link and old signed builds still point here, so they're not a pass
    const vouch = t ? 'info' : 'pass';
    if (id?.status === 'confirmed')
        ev.push({ check: 'identity', result: vouch, detail: `${idReg} ${q(id.name)} lists this repo as its source` });
    else if (id?.status === 'denied' && id.officialRepo)
        ev.push({ check: 'identity', result: 'fail', detail: `${id.via} claims ${q(id.name)}, but ${idReg} lists ${repoDisplay(id.officialRepo)} as its source` });
    else if (id?.status === 'unregistered')
        ev.push({ check: 'identity', result: 'info', detail: `${id.via} names ${q(id.name)}, which is not on ${idReg}` });
    if (f.attestedPackages.length)
        ev.push({ check: 'provenance', result: vouch, detail: `Signed builds come from this repo: ${f.attestedPackages.slice(0, 3).map(q).join(', ')}` });
    if (f.fork)
        ev.push({ check: 'fork', result: 'warn', detail: f.fork.parent ? `Fork of ${repoDisplay(f.fork.parent)}` : 'Repository is a fork' });
    if (t)
        ev.push({ check: 'takeover', result: 'fail', detail: `${REGISTRY_LABEL[t.registry]} ${q(t.name)} was last released ${t.released.slice(0, 10)}, before this repo was created` });
    if (f.embeds)
        ev.push({ check: 'name', result: 'fail', detail: `Repo name contains the address of ${repoDisplay(f.embeds)}` });
    const la = f.lookalikeOf;
    if (la)
        ev.push({
            check: 'lookalike',
            result: 'warn',
            detail: `${la.exact ? 'Same name as' : 'Name looks like a variant of'} ${REGISTRY_LABEL[la.registry]} ${q(la.name)}${la.downloads ? ` (${fmtDownloads(la.downloads)})` : ''}, whose official repo is ${repoDisplay(la.officialRepo)}`,
        });
    if (f.similarRepo)
        ev.push({ check: 'lookalike', result: 'warn', detail: `Same name as ${repoDisplay(f.similarRepo.repo)} (${fmtCount(f.similarRepo.stars)} stars)` });
    const parent = f.fork?.parent;
    const forkOfOfficial = id?.status === 'denied' && sameRepo(parent, id.officialRepo);
    const established = (f.stars ?? 0) >= ESTABLISHED_STARS && (f.ageDays ?? 0) >= ESTABLISHED_DAYS;
    if (id?.status === 'denied' && id.officialRepo && !forkOfOfficial)
        return out('IMPERSONATION', 'strong', `Copies the identity of ${q(id.name)}. The official source is ${repoDisplay(id.officialRepo)}.`, ev, githubPurl(id.officialRepo));
    // repojacking (see GitHubAdapter.takeover)
    if (t)
        return out('SUSPICIOUS', 'moderate', `${REGISTRY_LABEL[t.registry]} ${q(t.name)} points here, but this repo is newer than its latest release. The original repo was probably renamed or deleted, and someone else took over the name.`, ev);
    if (f.takeoverUnchecked && (f.attestedPackages.length || id?.status === 'confirmed'))
        return out('UNKNOWN', 'weak', "Couldn't check whether this repo was taken over from its original owner, so it can't be confirmed right now. Try again later.", ev);
    if (f.embeds)
        return out('SUSPICIOUS', 'strong', `Name copies the address of ${repoDisplay(f.embeds)}.`, ev, githubPurl(f.embeds));
    if (f.attestedPackages.length)
        return out('VERIFIED_OFFICIAL', 'strong', 'Official source of signed packages.', ev);
    if (id?.status === 'confirmed')
        return out('LIKELY_OFFICIAL', f.orgVerified ? 'strong' : 'moderate', `Official source of ${idReg} ${q(id.name)}.`, ev);
    if (f.fork)
        return parent
            ? out('SUSPICIOUS', 'moderate', `This is a fork. The official project is ${repoDisplay(parent)}.`, ev, githubPurl(parent))
            : out('SUSPICIOUS', 'weak', 'This is a fork, not the original project.', ev);
    // a name clash isn't a copy when the repo has years of history and thousands of stars (gin vs gun)
    if (la && !established)
        return out('SUSPICIOUS', 'moderate', `Not the official ${q(la.name)}. That lives at ${repoDisplay(la.officialRepo)}.`, ev, githubPurl(la.officialRepo));
    if (f.similarRepo && !established)
        return out('SUSPICIOUS', 'moderate', `Possible clone of ${repoDisplay(f.similarRepo.repo)}.`, ev, githubPurl(f.similarRepo.repo));
    // stars and a verified org are weak signals: they only count once every copy check has run.
    // otherwise an attacker could burn through our rate limit and slip past.
    if (f.checksIncomplete)
        return out('UNKNOWN', 'weak', "Some checks couldn't run (see below), so this can't be confirmed right now. Try again later.", ev);
    if (established)
        return out('LIKELY_OFFICIAL', 'weak', `Long-running original project, though no package registry links to it.`, ev);
    if (f.orgVerified)
        return out('LIKELY_OFFICIAL', 'weak', 'Owned by a GitHub-verified organization.', ev);
    return out('UNKNOWN', 'weak', UNCONFIRMED, ev);
}
