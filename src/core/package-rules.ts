// package verdicts as an ordered table: the first rule that holds decides. negative rules sit
// above positive ones on purpose. the first three answer before the package's details are worth
// listing, so they bring their own evidence; every rule below them gets the full list.

import { fmtCount, fmtDownloads, isQuiet, perWeek } from './popularity.js';
import { isOfficial } from './policy.js';
import { packagePurl, REGISTRY_LABEL } from './purl.js';
import { repoDisplay, sameRepo } from './repo.js';
import { ago, firstMatch, out, UNCONFIRMED, type Rule } from './rule-table.js';
import { q } from './sanitize.js';
import type { Backlink, Decision, Evidence, Lookalike, PackageFacts, Provenance, RepoRef, Subject } from './types.js';

// downloads per week; below this popularity doesn't tell us much
const WIDELY_USED = 100_000;
const PERIOD_WORD = { week: 'in the last week', month: 'in the last month', quarter: 'in the last 90 days', total: 'in total' } as const;

// younger than this and barely used = brand new (see the brand-new rule)
const NEW_DAYS = 30;

// a version this young gets a word of caution: a hijacked account's release is noticed and pulled
// within days, so the newest version is the one most worth waiting on
export const RECENT_DAYS = 7;

type Mismatch = Extract<Backlink, { status: 'mismatch' }>;

/** the facts as the table reads them: the derived values the rules share, worked out once */
interface PackageView {
  f: PackageFacts;
  /** the name as asked for, and quoted for output */
  raw: string;
  name: string;
  reg: string;
  purl: (n: string) => string;
  look: Lookalike | undefined;
  lookPurl: string | undefined;
  age: number | undefined;
  brandNew: boolean;
  /** this version came out in the last RECENT_DAYS */
  fresh: boolean;
  /** `verified` comes from deps.dev checking the sigstore bundle */
  signed: Provenance[];
  repo: RepoRef | undefined;
  provMatch: boolean;
  /** a signed build from another repo of the same owner (litellm signs from berriai/project-releaser) */
  provOwner: Provenance | undefined;
  provConflict: boolean;
  /** the source repo's manifest names another package */
  mismatch: Mismatch | undefined;
  /** monorepo sibling: another package's repo, shared owners or a build signed from there */
  sibling: boolean;
  /** another package's repo, and nothing says this one belongs there */
  borrowed: boolean;
  linked: boolean;
  /** the repo names some other package without vouching for this one, usually a monorepo root */
  unvouched: boolean;
}

export function decidePackage(subject: Subject, f: PackageFacts): Decision {
  const v = view(subject, f);
  const d = firstMatch(PACKAGE_RULES, v, early(v) ? [] : evidence(v));
  // a very new version is worth a word whatever else is known, unless the verdict is already about it.
  // kept out of the summary: the summary is what the hook hands the agent, and this is advice for the
  // person at the terminal, not a reason for the agent to go and pick another version
  if (!v.fresh || f.publishBreak || !(isOfficial(d.verdict) || d.verdict === 'UNKNOWN')) return d;
  return { ...d, caution: `Version ${q(f.version ?? '')} came out ${released(f)}. If you don't need the newest one, an older version has had more eyes on it.` };
}

function view(subject: Subject, f: PackageFacts): PackageView {
  const look = f.lookalike;
  const purl = (n: string) => packagePurl(f.registry, n);
  const signed = f.provenance.filter((p) => p.verified && p.repo);
  const repo = f.declaredRepo ?? signed[0]?.repo;
  const provMatch = signed.some((p) => sameRepo(p.repo, repo));
  const provOwner = provMatch ? undefined : signed.find((p) => repo && p.repo?.owner === repo.owner);
  const mismatch = f.backlink.status === 'mismatch' ? f.backlink : undefined;
  const sibling = !!mismatch?.confirmed && (mismatch.sameOwner === true || provMatch);
  return {
    f,
    raw: subject.name,
    name: q(subject.name),
    reg: REGISTRY_LABEL[f.registry],
    purl,
    look,
    lookPurl: look && purl(look.name),
    age: f.ageDays,
    brandNew: f.ageDays !== undefined && f.ageDays < NEW_DAYS && isQuiet(f.downloads),
    fresh: f.releaseAgeDays !== undefined && f.releaseAgeDays <= RECENT_DAYS,
    signed,
    repo,
    provMatch,
    provOwner,
    provConflict: !!f.declaredRepo && signed.length > 0 && !provMatch && !provOwner,
    mismatch,
    sibling,
    borrowed: !!mismatch?.confirmed && !sibling,
    linked: f.backlink.status === 'match' || sibling,
    unvouched: !!mismatch && !sibling,
  };
}

// deps.dev lists a version some minutes after the registry has it. one it doesn't list yet is that new
const released = (f: PackageFacts): string => (f.releaseUnindexed ? 'within the last hour or so' : ago(f.releaseAgeDays!));

const early = (v: PackageView) => !v.f.exists || !!v.f.securityHolder || !!v.f.missingVersion;

function lookEvidence(look: Lookalike | undefined, ev: Evidence[]): void {
  if (!look) return;
  if (look.successor) {
    ev.push({ check: 'lookalike', result: 'info', detail: `Came before ${q(look.name)} (${fmtDownloads(look.downloads)}), the name most projects use now` });
    return;
  }
  const age = look.subjectAgeDays === undefined ? '' : `, and this package is only ${look.subjectAgeDays} days old`;
  ev.push({ check: 'lookalike', result: 'warn', detail: `Name is close to popular package ${q(look.name)} (${fmtDownloads(look.downloads)})${age}` });
}

/** everything known about a package that exists, in the order it reads best */
function evidence(v: PackageView): Evidence[] {
  const { f, name, reg, repo, provMatch, provOwner, provConflict, mismatch, sibling, signed } = v;
  const ev: Evidence[] = [];
  ev.push({ check: 'registry', result: 'pass', detail: `Published on ${reg}${f.version ? ` (version ${q(f.version)})` : ''}` });
  if (f.downloads) ev.push({ check: 'popularity', result: 'info', detail: `${fmtCount(f.downloads.count)} downloads ${PERIOD_WORD[f.downloads.period]}` });
  if (f.ownerVerified) ev.push({ check: 'owner', result: 'pass', detail: `Name prefix is reserved for its verified owner on ${reg}` });
  if (f.deprecated) ev.push({ check: 'deprecated', result: 'warn', detail: 'This version is deprecated' });
  if (f.firstPublished && v.age !== undefined)
    ev.push(v.brandNew ? { check: 'age', result: 'warn', detail: `First published ${ago(v.age)}` } : { check: 'age', result: 'info', detail: `First published ${f.firstPublished.slice(0, 10)}` });
  if (v.fresh) ev.push({ check: 'release', result: 'warn', detail: `Version ${q(f.version ?? '')} was published ${released(f)}${f.releaseUnindexed ? ": deps.dev doesn't list it yet" : ''}` });

  if (f.declaredRepo) ev.push({ check: 'declared-repo', result: 'info', detail: `${reg} lists source ${repoDisplay(f.declaredRepo)}` });
  else if (f.declaredRepoRaw) ev.push({ check: 'declared-repo', result: 'warn', detail: `Source is not a GitHub repo: ${q(f.declaredRepoRaw)}` });
  else ev.push({ check: 'declared-repo', result: 'warn', detail: 'No source repository declared' });

  if (provMatch && repo) ev.push({ check: 'provenance', result: 'pass', detail: `Signed build provenance ties this version to ${repoDisplay(repo)}` });
  else if (provOwner) ev.push({ check: 'provenance', result: 'pass', detail: `Signed build came from ${repoDisplay(provOwner.repo!)}, under the same owner` });
  else if (provConflict) ev.push({ check: 'provenance', result: 'fail', detail: `Signed build came from ${repoDisplay(signed[0]!.repo!)}, not the declared repo` });
  else if (f.publishBreak) ev.push({ check: 'provenance', result: 'fail', detail: `${q(f.publishBreak.lastSigned)} and the versions around it had signed build provenance; this one has none` });
  else if (f.provenanceClaimed) ev.push({ check: 'provenance', result: 'info', detail: 'Provenance published but not yet independently verified' });
  else ev.push({ check: 'provenance', result: 'info', detail: 'No signed build provenance' });

  const b = f.backlink;
  if (b.status === 'match') ev.push({ check: 'backlink', result: 'pass', detail: `Source repo's ${b.file ?? f.manifest} names ${name}` });
  else if (mismatch && sibling)
    ev.push({ check: 'backlink', result: 'pass', detail: `Lives in the repo of ${reg} ${q(mismatch.claimedName)}, ${mismatch.sameOwner ? 'published by the same owners' : 'and its signed build comes from there'}` });
  else if (mismatch)
    ev.push({
      check: 'backlink',
      result: mismatch.confirmed ? 'fail' : 'warn',
      detail: mismatch.confirmed
        ? `Source repo belongs to ${q(mismatch.claimedName)}, and ${reg} ${q(mismatch.claimedName)} confirms that repo${mismatch.sameOwner === false ? ', but has different owners' : ''}`
        : `Source repo's ${f.manifest} names ${q(mismatch.claimedName)}, not ${name}`,
    });
  else if (b.status === 'inconclusive') ev.push({ check: 'backlink', result: 'info', detail: b.reason });

  lookEvidence(v.look, ev);
  return ev;
}

const PACKAGE_RULES: readonly Rule<PackageView>[] = [
  {
    id: 'missing',
    when: (v) => !v.f.exists,
    then: (v, ev) => {
      ev.push({ check: 'registry', result: 'fail', detail: `${v.name} is not published on ${v.reg}` });
      if (v.f.removed) ev.push({ check: 'removed', result: 'fail', detail: `${v.reg} took down a package with this name (usually done for malware)` });
      lookEvidence(v.look, ev);
      const gone = v.f.removed ? `Package was taken down by ${v.reg}.` : `Package does not exist on ${v.reg}.`;
      return v.look
        ? out('NOT_FOUND', 'strong', `${gone} Did you mean ${q(v.look.name)}?`, ev, v.lookPurl)
        : out('NOT_FOUND', 'strong', v.f.removed ? gone : `${gone} It may be a made-up name.`, ev);
    },
  },
  {
    id: 'security-holder',
    when: (v) => !!v.f.securityHolder,
    then: (v, ev) => {
      ev.push({ check: 'registry', result: 'fail', detail: 'npm removed this package for security reasons; only a placeholder remains' });
      lookEvidence(v.look, ev);
      return v.look
        ? out('SUSPICIOUS', 'strong', `Removed by npm as malicious. Did you mean ${q(v.look.name)}?`, ev, v.lookPurl)
        : out('SUSPICIOUS', 'strong', 'Removed by npm for security reasons.', ev);
    },
  },
  {
    id: 'missing-version',
    when: (v) => !!v.f.missingVersion,
    then: (v, ev) => {
      const latest = v.f.version ? ` The latest is ${q(v.f.version)}.` : '';
      ev.push({ check: 'version', result: 'fail', detail: `${v.reg} has no version ${q(v.f.missingVersion!)} of ${v.name}` });
      return out('NOT_FOUND', 'strong', `Version ${q(v.f.missingVersion!)} of ${v.name} doesn't exist.${latest}`, ev, v.purl(v.raw));
    },
  },
  // from here on the package exists, and `ev` is the full list from evidence()
  {
    id: 'borrowed-repo',
    when: (v) => v.borrowed,
    then: (v, ev) => {
      const other = v.mismatch!.claimedName;
      return out('IMPERSONATION', v.mismatch!.sameOwner === false ? 'strong' : 'moderate', `Claims the source repo of ${q(other)}. Use ${q(other)} instead.`, ev, v.purl(other));
    },
  },
  {
    id: 'provenance-conflict',
    when: (v) => v.provConflict,
    then: (v, ev) =>
      v.f.provenanceUnresolved
        ? out('UNKNOWN', 'weak', "The signed build names a different repo, and GitHub couldn't be asked whether it's the same one renamed. Try again later.", ev)
        : out('SUSPICIOUS', 'moderate', 'Declared source and signed build source disagree.', ev),
  },
  {
    id: 'older-generation',
    when: (v) => !!v.look?.successor,
    then: (v, ev) => out('UNKNOWN', 'moderate', `An older package that came before ${q(v.look!.name)}. Use ${q(v.look!.name)} unless you need this one.`, ev, v.lookPurl),
  },
  {
    id: 'typosquat',
    when: (v) => !!v.look,
    then: (v, ev) => out('SUSPICIOUS', v.linked ? 'moderate' : 'strong', `Possible typosquat of ${q(v.look!.name)}.`, ev, v.lookPurl),
  },
  {
    // a brand-new upload shows a placeholder for a few minutes. the typosquat rules above still apply
    id: 'still-processing',
    when: (v) => !!v.f.staging,
    then: (_v, ev) => {
      ev.push({ check: 'registry', result: 'info', detail: 'npm is still processing this package (only a placeholder version is visible)' });
      return out('UNKNOWN', 'weak', 'npm is still processing this package. Check again in a few minutes.', ev);
    },
  },
  {
    // a typosquat usually has its own matching repo and even its own signed builds, so nothing
    // below this line means much if the typo check didn't run
    id: 'typo-check-failed',
    when: (v) => !!v.f.lookalikeUnchecked,
    then: (_v, ev) => {
      ev.push({ check: 'lookalike', result: 'warn', detail: 'The typo check could not run' });
      return out('UNKNOWN', 'weak', "The typo check couldn't run, so this can't be confirmed right now. Try again later.", ev);
    },
  },
  {
    id: 'age-check-failed',
    when: (v) => !!v.f.ageUnchecked,
    then: (_v, ev) => {
      ev.push({ check: 'age', result: 'warn', detail: 'Could not check when this package was first published' });
      return out('UNKNOWN', 'weak', "Couldn't check how new this package is, so it can't be confirmed right now. Try again later.", ev);
    },
  },
  {
    // made-up names get exploited like this: an AI suggests a package that doesn't exist, and someone
    // registers it. a matching repo, even a signed build, is cheap to set up for a name that new.
    // a reserved prefix can't be squatted, however new the name is
    id: 'brand-new',
    when: (v) => v.brandNew && !v.f.ownerVerified,
    then: (v, ev) =>
      v.provMatch || !!v.provOwner || v.linked
        ? out('UNKNOWN', 'weak', `Brand new (first published ${ago(v.age!)}) and barely used. Its source checks out, but a name this new can't be confirmed yet. Make sure it's the package you meant.`, ev)
        : out('SUSPICIOUS', 'moderate', `Brand new (first published ${ago(v.age!)}), barely used, and no source repo backs it up. Made-up package names get registered like this. Make sure it's the package you meant.`, ev),
  },
  {
    // the project signed its builds until this week. a stolen login publishes from a laptop with
    // a token, and that's exactly what it looks like. so does a project that changed its build, which
    // is why this is a question and not a block
    id: 'publish-break',
    when: (v) => !!v.f.publishBreak,
    then: (v, ev) => {
      const last = q(v.f.publishBreak!.lastSigned);
      return out(
        'UNKNOWN',
        'moderate',
        `Earlier versions came with signed build provenance (the last was ${last}) and this one doesn't. A stolen maintainer login publishes like this, and so does a project that changed how it builds. Stay on ${last} until the project says which.`,
        ev,
      );
    },
  },
  {
    id: 'signed-build',
    when: (v) => v.provMatch && !v.unvouched,
    then: (v, ev) => out('VERIFIED_OFFICIAL', v.linked ? 'strong' : 'moderate', `Signed build and source repo confirm this is the official ${v.name}.`, ev),
  },
  {
    id: 'signed-by-owner',
    when: (v) => !!v.provOwner && v.linked,
    then: (v, ev) => out('VERIFIED_OFFICIAL', 'moderate', `Signed build and source repo confirm this is the official ${v.name}.`, ev),
  },
  {
    id: 'reserved-prefix',
    when: (v) => !!v.f.ownerVerified && !v.unvouched,
    then: (v, ev) => out('LIKELY_OFFICIAL', 'strong', `Published under a name prefix ${v.reg} has verified for its owner.`, ev),
  },
  {
    id: 'monorepo-sibling',
    when: (v) => v.sibling,
    then: (v, ev) => out('LIKELY_OFFICIAL', 'moderate', `Part of the ${q(v.mismatch!.claimedName)} project: same source repo, same owners.`, ev),
  },
  {
    id: 'backlink',
    when: (v) => v.linked || v.provMatch,
    then: (_v, ev) => out('LIKELY_OFFICIAL', 'moderate', 'Package and source repo point to each other.', ev),
  },
  {
    id: 'widely-used',
    when: (v) => !!v.f.downloads && perWeek(v.f.downloads) >= WIDELY_USED,
    then: (_v, ev) => out('LIKELY_OFFICIAL', 'weak', 'Widely used package. Its source repo could not be double-checked.', ev),
  },
  { id: 'unconfirmed', when: () => true, then: (_v, ev) => out('UNKNOWN', 'weak', UNCONFIRMED, ev) },
];
