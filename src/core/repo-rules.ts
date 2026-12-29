// repo verdicts as an ordered table: the first rule that holds decides. negative rules first,
// then the checks that vouch for a repo, then the weak signals that only count once every copy
// check has run (an attacker could burn through our rate limit to skip those otherwise).

import { fmtCount, fmtDownloads } from './popularity.js';
import { githubPurl, REGISTRY_LABEL } from './purl.js';
import { repoDisplay, sameRepo } from './repo.js';
import { firstMatch, out, UNCONFIRMED, type Rule } from './rule-table.js';
import { q } from './sanitize.js';
import type { Decision, Evidence, RepoFacts, RepoIdentity, RepoRef } from './types.js';

// repos in languages we don't have a registry for (go, c, ...) can still be judged by track record.
// stars can be bought, but not thousands of them on a repo that's been around for years.
const ESTABLISHED_STARS = 5000;
const ESTABLISHED_DAYS = 365;

interface RepoView {
  f: RepoFacts;
  id: RepoIdentity | undefined;
  /** the registry's label for `id` */
  idReg: string | undefined;
  parent: RepoRef | undefined;
  /** a fork of the repo the registry names as official: not an impersonation, a fork */
  forkOfOfficial: boolean;
  established: boolean;
}

export function decideRepo(f: RepoFacts): Decision {
  if (!f.exists || !f.repo) return out('NOT_FOUND', 'strong', 'Repository does not exist or is private.', [{ check: 'repo', result: 'fail', detail: 'Repository not found' }]);
  const id = f.identity;
  const parent = f.fork?.parent;
  const v: RepoView = {
    f,
    id,
    idReg: id && REGISTRY_LABEL[id.registry],
    parent,
    forkOfOfficial: id?.status === 'denied' && sameRepo(parent, id.officialRepo),
    established: (f.stars ?? 0) >= ESTABLISHED_STARS && (f.ageDays ?? 0) >= ESTABLISHED_DAYS,
  };
  return firstMatch(REPO_RULES, v, evidence(v));
}

function evidence({ f, id, idReg }: RepoView): Evidence[] {
  const ev: Evidence[] = [];
  const here = f.repo!;
  ev.push({ check: 'repo', result: 'pass', detail: `${repoDisplay(here)}${f.stars !== undefined ? `, ${fmtCount(f.stars)} stars` : ''}${f.createdAt ? `, created ${f.createdAt.slice(0, 10)}` : ''}` });
  if (f.apiUnavailable) ev.push({ check: 'github', result: 'warn', detail: `api.github.com rate limit reached: ${f.apiUnavailable.found ? '' : 'existence, '}fork, age, rename and owner checks did not run` });
  if (f.renamedFrom) ev.push({ check: 'renamed', result: 'info', detail: `Moved from ${repoDisplay(f.renamedFrom)}` });
  if (f.archived) ev.push({ check: 'archived', result: 'warn', detail: 'Repository is archived (no longer maintained)' });
  if (f.orgVerified) ev.push({ check: 'owner', result: 'pass', detail: 'Owner is a GitHub-verified organization' });

  const t = f.takeover;
  // after a takeover the registry link and old signed builds still point here, so they're not a pass
  const vouch = t ? 'info' : 'pass';
  if (id?.status === 'confirmed') ev.push({ check: 'identity', result: vouch, detail: `${idReg} ${q(id.name)} lists this repo as its source` });
  else if (id?.status === 'denied' && id.officialRepo && id.unresolved)
    ev.push({ check: 'identity', result: 'warn', detail: `${id.via} claims ${q(id.name)}, and ${idReg} lists ${repoDisplay(id.officialRepo)} as its source. Whether that is this repo under an earlier name was not checked` });
  else if (id?.status === 'denied' && id.officialRepo)
    ev.push({ check: 'identity', result: 'fail', detail: `${id.via} claims ${q(id.name)}, but ${idReg} lists ${repoDisplay(id.officialRepo)} as its source` });
  else if (id?.status === 'unregistered') ev.push({ check: 'identity', result: 'info', detail: `${id.via} names ${q(id.name)}, which is not on ${idReg}` });

  if (f.attestedPackages.length)
    ev.push({ check: 'provenance', result: vouch, detail: `Signed builds come from this repo: ${f.attestedPackages.slice(0, 3).map(q).join(', ')}` });
  if (f.fork) ev.push({ check: 'fork', result: 'warn', detail: f.fork.parent ? `Fork of ${repoDisplay(f.fork.parent)}` : 'Repository is a fork' });
  if (t) ev.push({ check: 'takeover', result: 'fail', detail: `${REGISTRY_LABEL[t.registry]} ${q(t.name)} was last released ${t.released.slice(0, 10)}, before this repo was created` });
  if (f.embeds) ev.push({ check: 'name', result: 'fail', detail: `Repo name contains the address of ${repoDisplay(f.embeds)}` });
  const la = f.lookalikeOf;
  if (la)
    ev.push({
      check: 'lookalike',
      result: 'warn',
      detail: `${la.exact ? 'Same name as' : 'Name looks like a variant of'} ${REGISTRY_LABEL[la.registry]} ${q(la.name)}${la.downloads ? ` (${fmtDownloads(la.downloads)})` : ''}, whose official repo is ${repoDisplay(la.officialRepo)}${la.unresolved ? '. Whether that is this repo under an earlier name was not checked' : ''}`,
    });
  if (f.similarRepo) ev.push({ check: 'lookalike', result: 'warn', detail: `Same name as ${repoDisplay(f.similarRepo.repo)} (${fmtCount(f.similarRepo.stars)} stars)` });
  return ev;
}

const REPO_RULES: readonly Rule<RepoView>[] = [
  {
    // api.github.com couldn't be asked. what deps.dev and the raw files said is in the evidence, and
    // the answer says what wasn't checked rather than a bare "can't confirm"
    id: 'api-unavailable',
    when: (v) => !!v.f.apiUnavailable,
    then: (v, ev) => {
      const known = [
        ...(v.id?.status === 'confirmed' ? [`${v.idReg} ${q(v.id.name)} lists it as its source`] : []),
        ...(v.f.attestedPackages.length ? ['signed builds come from it'] : []),
      ];
      const missed = `${v.f.apiUnavailable!.found ? '' : 'whether it exists, '}whether it's a fork, when it was created and who owns it`;
      // a name that points at another project is the thing to know before using this, proven or not
      const la = v.f.lookalikeOf;
      const doubt = la ? ` Its name ${la.exact ? 'is the same as' : 'is close to'} ${REGISTRY_LABEL[la.registry]} ${q(la.name)}, whose source is listed as ${repoDisplay(la.officialRepo)}, so check that this is the repo you meant.` : '';
      return out(
        'UNKNOWN',
        'weak',
        `GitHub's API limit was reached, so ${missed} couldn't be checked.${known.length ? ` What could be: ${known.join(', and ')}.` : ''}${doubt} Set GITHUB_TOKEN to raise the limit, or try again in an hour.`,
        ev,
      );
    },
  },
  {
    id: 'impersonation',
    when: (v) => v.id?.status === 'denied' && !!v.id.officialRepo && !v.id.unresolved && !v.forkOfOfficial,
    then: (v, ev) => out('IMPERSONATION', 'strong', `Copies the identity of ${q(v.id!.name)}. The official source is ${repoDisplay(v.id!.officialRepo!)}.`, ev, githubPurl(v.id!.officialRepo!)),
  },
  {
    // repojacking (see GitHubAdapter.takeover)
    id: 'takeover',
    when: (v) => !!v.f.takeover,
    then: (v, ev) => {
      const t = v.f.takeover!;
      return out('SUSPICIOUS', 'moderate', `${REGISTRY_LABEL[t.registry]} ${q(t.name)} points here, but this repo is newer than its latest release. The original repo was probably renamed or deleted, and someone else took over the name.`, ev);
    },
  },
  {
    id: 'takeover-unchecked',
    when: (v) => !!v.f.takeoverUnchecked && (v.f.attestedPackages.length > 0 || v.id?.status === 'confirmed'),
    then: (_v, ev) => out('UNKNOWN', 'weak', "Couldn't check whether this repo was taken over from its original owner, so it can't be confirmed right now. Try again later.", ev),
  },
  {
    id: 'embedded-address',
    when: (v) => !!v.f.embeds,
    then: (v, ev) => out('SUSPICIOUS', 'strong', `Name copies the address of ${repoDisplay(v.f.embeds!)}.`, ev, githubPurl(v.f.embeds!)),
  },
  {
    id: 'signed-packages',
    when: (v) => v.f.attestedPackages.length > 0,
    then: (_v, ev) => out('VERIFIED_OFFICIAL', 'strong', 'Official source of signed packages.', ev),
  },
  {
    id: 'registry-confirmed',
    when: (v) => v.id?.status === 'confirmed',
    then: (v, ev) => out('LIKELY_OFFICIAL', v.f.orgVerified ? 'strong' : 'moderate', `Official source of ${v.idReg} ${q(v.id!.name)}.`, ev),
  },
  {
    id: 'fork',
    when: (v) => !!v.f.fork,
    then: (v, ev) =>
      v.parent
        ? out('SUSPICIOUS', 'moderate', `This is a fork. The official project is ${repoDisplay(v.parent)}.`, ev, githubPurl(v.parent))
        : out('SUSPICIOUS', 'weak', 'This is a fork, not the original project.', ev),
  },
  {
    // a name clash isn't a copy when the repo has years of history and thousands of stars (gin vs gun)
    id: 'lookalike',
    when: (v) => !!v.f.lookalikeOf && !v.f.lookalikeOf.unresolved && !v.established,
    then: (v, ev) => {
      const la = v.f.lookalikeOf!;
      return out('SUSPICIOUS', 'moderate', `Not the official ${q(la.name)}. That lives at ${repoDisplay(la.officialRepo)}.`, ev, githubPurl(la.officialRepo));
    },
  },
  {
    id: 'similar-repo',
    when: (v) => !!v.f.similarRepo && !v.established,
    then: (v, ev) => out('SUSPICIOUS', 'moderate', `Possible clone of ${repoDisplay(v.f.similarRepo!.repo)}.`, ev, githubPurl(v.f.similarRepo!.repo)),
  },
  {
    // stars and a verified org are weak signals: they only count once every copy check has run
    id: 'checks-incomplete',
    when: (v) => !!v.f.checksIncomplete,
    then: (_v, ev) => out('UNKNOWN', 'weak', "Some checks couldn't run (see below), so this can't be confirmed right now. Try again later.", ev),
  },
  {
    id: 'established',
    when: (v) => v.established,
    then: (_v, ev) => out('LIKELY_OFFICIAL', 'weak', `Long-running original project, though no package registry links to it.`, ev),
  },
  {
    id: 'verified-org',
    when: (v) => !!v.f.orgVerified,
    then: (_v, ev) => out('LIKELY_OFFICIAL', 'weak', 'Owned by a GitHub-verified organization.', ev),
  },
  { id: 'unconfirmed', when: () => true, then: (_v, ev) => out('UNKNOWN', 'weak', UNCONFIRMED, ev) },
];
