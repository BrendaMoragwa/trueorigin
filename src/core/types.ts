/** registries we know. packages can be checked on all but gem and composer; repo and site checks use all of them */
export type RegistryId = PackageEcosystem | 'gem' | 'composer';

export type PackageEcosystem = 'npm' | 'pypi' | 'cargo' | 'nuget' | 'maven';
export type Ecosystem = PackageEcosystem | 'github' | 'site' | 'skill';

export interface Subject {
  ecosystem: Ecosystem;
  /** package name, "owner/repo" for github and skills, the (punycode) host for a site, a folder for a local skill */
  name: string;
  /** package version, or for skills the git ref */
  version?: string;
  input: string;
  /** sites only: the package or repo the site should belong to (--for) */
  for?: string;
  /** skills only: which skill, by name or by path in the repo */
  skill?: string;
  /** skills only: `name` is a folder on this machine */
  local?: boolean;
  /** skills only: `name` is a host we have no way to read skills from */
  elsewhere?: boolean;
  /** skills only: the repo was asked about as a plugin marketplace (plugin:owner/repo), not for one skill in it */
  plugins?: boolean;
}

/** github repo, lowercased */
export interface RepoRef {
  owner: string;
  repo: string;
  /** monorepo package dir */
  path?: string;
}

export type VerdictLevel =
  | 'VERIFIED_OFFICIAL'
  | 'LIKELY_OFFICIAL'
  | 'UNKNOWN'
  | 'SUSPICIOUS'
  | 'IMPERSONATION'
  | 'NOT_FOUND';

export type CheckResult = 'pass' | 'fail' | 'warn' | 'info';

export interface Evidence {
  check: string;
  result: CheckResult;
  detail: string;
}

/**
 * how much evidence backs the verdict. not a percentage on purpose: the rules assign it,
 * nothing measures it. real numbers can come once there's a dataset.
 */
export type Strength = 'strong' | 'moderate' | 'weak';

export interface Decision {
  verdict: VerdictLevel;
  strength: Strength;
  canonical?: string;
  summary: string;
  evidence: Evidence[];
  /** a skill from github: the commit that was checked, so an install can be held to it */
  commit?: string;
  /** skills only: what reading it found */
  contents?: Contents;
  /** the summary in its parts, when it has them: what happened, why, and what the user can do about it */
  parts?: { what: string; why: string; next: string };
  /**
   * advice that leaves the verdict as it is: packages only, a version that is days old. the cli prints
   * it. it is not in `summary`, which is what the hook hands the agent
   */
  caution?: string;
  /** a repo of several skills: one row each, worst first */
  skills?: SkillRow[];
}

/**
 * what reading a skill found. kept apart from the verdict on purpose: the verdict says who made it,
 * and a skill nobody can vouch for isn't a fake. blocked: part of it is hidden or does harm.
 * unread: none of it could be read, so nothing is known about it.
 */
export type Contents = 'clear' | 'warnings' | 'blocked' | 'unread';

export interface SkillRow {
  name: string;
  verdict: VerdictLevel;
  contents: Contents;
  /** a few words, e.g. "changed copy of Anthropic's skill" */
  why: string;
  canonical?: string;
  /** the skill's files as one fingerprint. the same files give the same one, in a repo or on disk. none for a skill that wasn't read in full */
  digest?: string;
}

/** public output. bump schemaVersion on breaking changes */
export interface Verdict extends Decision {
  schemaVersion: '1';
  input: string;
  subject: string;
  checkedAt: string;
}

/** registries report downloads over different windows, so keep the window with the number */
export interface Downloads {
  count: number;
  /** total = all time (nuget only reports that) */
  period: 'week' | 'month' | 'quarter' | 'total';
}

export interface Lookalike {
  name: string;
  downloads: Downloads;
  /** set when flagged for being new, not for the download gap (downloads can be botted, age can't) */
  subjectAgeDays?: number;
  /** the look-alike is this name plus a number, published later */
  successor?: boolean;
}

export type Backlink =
  /** file = the one that named it, when it isn't the registry's usual manifest */
  | { status: 'match'; file?: string }
  /** confirmed = the other package also lists this repo. sameOwner is only looked up when it does */
  | { status: 'mismatch'; claimedName: string; confirmed: boolean; sameOwner?: boolean }
  | { status: 'inconclusive'; reason: string }
  | { status: 'none' };

export interface Provenance {
  repo?: RepoRef;
  verified: boolean;
}

export interface PackageFacts {
  kind: 'package';
  registry: PackageEcosystem;
  /** file in the source repo that declares the package name, e.g. package.json */
  manifest: string;
  exists: boolean;
  version?: string;
  deprecated?: boolean;
  downloads?: Downloads;
  /** the registry took this name down (usually malware) */
  removed?: boolean;
  declaredRepo?: RepoRef;
  /** set when the repo url isn't on github (or can't be parsed) */
  declaredRepoRaw?: string;
  provenance: Provenance[];
  /** registry lists an attestation, but deps.dev hasn't verified it (yet) */
  provenanceClaimed?: boolean;
  /** the signed build names another repo, and github couldn't say whether it's the declared one renamed */
  provenanceUnresolved?: boolean;
  backlink: Backlink;
  lookalike?: Lookalike;
  /** npm's "0.0.1-security" placeholder for removed malware */
  securityHolder?: boolean;
  /** published under a name prefix the registry verified for its owner (nuget prefix reservation) */
  ownerVerified?: boolean;
  /** npm is still processing a new upload, only a placeholder is visible */
  staging?: boolean;
  /** exact version that was asked for but doesn't exist (agents invent versions too) */
  missingVersion?: string;
  /** the typo check couldn't run, so a self-consistent typosquat would look fine */
  lookalikeUnchecked?: boolean;
  /** first release ever, only looked up for barely used packages (and near giants) */
  firstPublished?: string;
  ageDays?: number;
  /** barely used, and the age lookup failed, so "brand new" couldn't be ruled out */
  ageUnchecked?: boolean;
  /** when the checked version came out */
  releasedAt?: string;
  releaseAgeDays?: number;
  /** no date for it: deps.dev knows the package and not yet this version, so it is minutes old. releaseAgeDays is 0 */
  releaseUnindexed?: boolean;
  /** the version is days old and has no signed build, where the settled versions before it did. lastSigned = the latest that did */
  publishBreak?: { lastSigned: string };
  errors: string[];
}

export interface RepoIdentity {
  registry: RegistryId;
  name: string;
  /** where the name came from: a manifest file, or just the repo name */
  via: string;
  /** denied = the registry lists a different repo for this name */
  status: 'confirmed' | 'denied' | 'unregistered';
  officialRepo?: RepoRef;
  /** denied, but github couldn't be asked whether officialRepo is this repo under an earlier name */
  unresolved?: boolean;
  /** the registry's current version, and when it came out (when the registry says) */
  version?: string;
  released?: string;
}

export interface RepoFacts {
  kind: 'github';
  exists: boolean;
  repo?: RepoRef;
  renamedFrom?: RepoRef;
  fork?: { parent?: RepoRef };
  archived?: boolean;
  createdAt?: string;
  ageDays?: number;
  stars?: number;
  orgVerified?: boolean;
  /** packages with verified provenance pointing here */
  attestedPackages: string[];
  identity?: RepoIdentity;
  /** repo name contains another repo's address, e.g. https-github.com-berriai-litellm */
  embeds?: RepoRef;
  /** repo name matches, or is a typo/decoy of, a popular package that lives somewhere else */
  /** unresolved: github couldn't be asked whether officialRepo was renamed to this repo, so it's a doubt, not a finding */
  lookalikeOf?: { registry: RegistryId; name: string; officialRepo: RepoRef; downloads?: Downloads; exact: boolean; unresolved?: boolean };
  similarRepo?: { repo: RepoRef; stars: number };
  /** a package points here, but its latest release is older than the repo: the name was likely re-registered */
  takeover?: { registry: RegistryId; name: string; released: string };
  /** the takeover check failed, so registry links and signed builds can't vouch for the repo */
  takeoverUnchecked?: boolean;
  /** a check that could have found a problem failed, so weak positive signals don't count */
  checksIncomplete?: boolean;
  /** api.github.com was out of quota, so only deps.dev and the raw files were asked. found = codeload confirmed the repo is there */
  apiUnavailable?: { found: boolean };
  errors: string[];
}

/** a site some project lists as its home, and who lists it */
export interface ListedSite {
  /** registrable domain, e.g. pytorch.org (or requests.readthedocs.io on shared hosting) */
  site: string;
  url: string;
  /** "PyPI page", "github.com/pytorch/pytorch" */
  source: string;
}

/** the project a site was compared against */
export interface SiteProject {
  /** npm "next", github.com/pytorch/pytorch */
  label: string;
  canonical: string;
  /** asked = --for. same = the site has the project's name. doctored = the name plus decoy words, or a typo of it */
  how: 'asked' | 'same' | 'doctored';
  /** "225.0M/week", "98.1k stars" */
  popularity?: string;
  sites: ListedSite[];
}

export interface SiteFacts {
  kind: 'site';
  /** as asked, in punycode */
  host: string;
  /** set when it differs from `host` (internationalized names) */
  unicodeHost?: string;
  /** registrable domain: what someone actually owns */
  site: string;
  /** a site that hosts pages for many projects (docs.rs, npmjs.com), so the domain says nothing */
  sharedHost?: boolean;
  /** dns says the host exists. undefined = couldn't ask */
  resolves?: boolean;
  /** rdap. undefined = no rdap for this tld, or the lookup failed */
  registered?: boolean;
  registeredAt?: string;
  ageDays?: number;
  /** why there's no registration date */
  ageUnknown?: 'tld' | 'error';
  project?: SiteProject;
  /** --for named something that isn't official itself, so it can't vouch for anything */
  forRejected?: string;
  /** the plain latin name an internationalized one passes for (a greek o in pytorch.org reads as pytorch.org) */
  readsAs?: string;
  /** a label mixes latin with another alphabet, which browsers won't even display as text */
  mixedScripts?: boolean;
  errors: string[];
}

/** what backs a repo on the list as a company's own. site and org together need no person (docs/adr/0004) */
export interface SourceProof {
  /** host of the company's page that names the repo */
  site?: string;
  /** that page couldn't be read since this day (yyyy-mm-dd), so `site` is the last answer we got */
  unread?: string;
  /** website of the verified GitHub organization that owns the repo */
  org?: string;
  /** a maintainer vouched for it by hand */
  approved?: true;
  /** a public plugin directory (owner/repo) lists the repo as this publisher's. one-way, like `site` */
  directory?: string;
}

/**
 * where a source on the index came from (docs/adr/0005). company: on the list, checked two ways.
 * directory: a plugin directory points at it. community: found by its GitHub topics, nobody vouches
 */
export type SourceKind = 'company' | 'directory' | 'community';

/** what is known about a community repo: a number anyone can inflate, and a date nobody can */
export interface Community {
  stars: number;
  /** yyyy-mm-dd the repo was created */
  since: string;
}

/** why there was no list. `fix`: what to do when trying again won't help */
export interface NoList {
  reason: string;
  fix?: string;
}

/** how a skill relates to the skills we know */
export type SkillOrigin =
  /** fetched straight from a repo on the index */
  | { match: 'source'; kind: SourceKind; company: string; repo: string; proof: SourceProof; retired: boolean; newer: string[]; version?: SkillVersionState; date?: string; community?: Community }
  /** every file matches a version that repo published */
  | { match: 'exact'; kind: SourceKind; company: string; repo: string; path: string; proof: SourceProof; version: SkillVersionState; date: string; newer: string[]; community?: Community }
  /** matches a fingerprint the company publishes on its own website */
  | { match: 'site'; company: string; host: string }
  /** close to a known skill, but not the same */
  | { match: 'changed'; kind: SourceKind; company: string; repo: string; path: string; date: string; changed: string[]; added: string[]; missing: string[]; community?: Community }
  /** says it's from a company on the list, and matches nothing that company published. companies only: a login isn't a claim */
  | { match: 'claims'; company: string; repo?: string }
  /** in a company's repo, but inside a plugin whose manifest names someone else as the author */
  | { match: 'vendored'; company: string; repo: string; by: string }
  /** asked for by ref in a listed repo, and not files we know from its history. github serves pull requests and fork commits under the parent's address */
  | { match: 'unlisted-ref'; company: string; repo: string }
  | { match: 'none'; sameNameAs?: { company: string; repo: string; path: string } }
  | ({ match: 'unchecked' } & NoList);

export type SkillVersionState = 'current' | 'older' | 'removed' | 'retired' | 'unindexed';

export interface SkillFinding {
  rule: string;
  kind: 'hidden' | 'harmful' | 'concern' | 'note';
  what: string;
  file: string;
  line?: number;
  more: number;
}

export interface SkillReport {
  /** folder inside the repo, "" for the top */
  path: string;
  /** from the front matter, or the folder name. letters, digits and dashes only */
  name: string;
  files: number;
  scripts: number;
  findings: SkillFinding[];
  bundled: string[];
  origin: SkillOrigin;
  /** fingerprint of the files (see seal in skills/fingerprint.ts). none when it wasn't read in full */
  digest?: string;
  /** why it wasn't read in full. nothing was looked for in the part that was */
  unread?: string;
}

export interface SkillFacts {
  kind: 'skill';
  /** github source, when it came from one */
  repo?: RepoRef;
  /** what was asked for: a tag, branch or commit */
  ref?: string;
  /** the commit that was actually checked */
  commit?: string;
  /** the repo (or folder) was there */
  exists: boolean;
  /** the skill asked for, when one was named and it isn't there */
  missing?: string;
  skills: SkillReport[];
  /** the source is there, but none of it could be read: it's on a host we can't read, or too big to download */
  unreadable?: { why: 'host'; host: string } | { why: 'size' };
  /**
   * asked about as a plugin marketplace. `source`: what the index knows the repo as, when it lists it.
   * `unchecked`: the index couldn't be loaded, and why. `offBranch`: the repo is listed, but it was asked for by
   * ref, and only the default branch is the publisher's for certain
   */
  marketplace?: { source?: IndexedSource; unchecked?: NoList; offBranch?: IndexedSource };
  errors: string[];
}

/** a repo the index lists, and how it earned its place */
export interface IndexedSource {
  kind: SourceKind;
  company: string;
  repo: string;
  proof: SourceProof;
  community?: Community;
}

export type Facts = PackageFacts | RepoFacts | SiteFacts | SkillFacts;

export interface HttpResult {
  status: number;
  body: string;
}

export interface HttpClient {
  /** `maxBytes`: a higher limit for a file known to be big (the skill index). the default suits api answers */
  get(url: string, maxBytes?: number, timeoutMs?: number): Promise<HttpResult>;
  /** raw bytes as they arrive, never cached (tarballs). optional: only the skill check needs it */
  getStream?(url: string, maxBytes: number): Promise<{ status: number; body: AsyncIterable<Uint8Array> | Iterable<Uint8Array> }>;
  /** the status of a GET with the body dropped unread, for "is it there" questions about big files. optional */
  status?(url: string): Promise<number>;
}

export interface SourceAdapter<F extends Facts = Facts> {
  readonly ecosystem: Ecosystem;
  collect(subject: Subject): Promise<F>;
  /** optional batch warm-up before checking many subjects (e.g. one bulk downloads call) */
  prefetch?(subjects: readonly Subject[]): Promise<void>;
}
