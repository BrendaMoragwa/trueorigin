/** registries we know. packages can be checked on all but gem and composer; repo and site checks use all of them */
export type RegistryId = PackageEcosystem | 'gem' | 'composer';

export type PackageEcosystem = 'npm' | 'pypi' | 'cargo' | 'nuget' | 'maven';
export type Ecosystem = PackageEcosystem | 'github' | 'site';

export interface Subject {
  ecosystem: Ecosystem;
  /** package name, "owner/repo" for github, the (punycode) host for a site */
  name: string;
  version?: string;
  input: string;
  /** sites only: the package or repo the site should belong to (--for) */
  for?: string;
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
  lookalikeOf?: { registry: RegistryId; name: string; officialRepo: RepoRef; downloads?: Downloads; exact: boolean };
  similarRepo?: { repo: RepoRef; stars: number };
  /** a package points here, but its latest release is older than the repo: the name was likely re-registered */
  takeover?: { registry: RegistryId; name: string; released: string };
  /** the takeover check failed, so registry links and signed builds can't vouch for the repo */
  takeoverUnchecked?: boolean;
  /** a check that could have found a problem failed, so weak positive signals don't count */
  checksIncomplete?: boolean;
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

export type Facts = PackageFacts | RepoFacts | SiteFacts;

export interface HttpResult {
  status: number;
  body: string;
}

export interface HttpClient {
  get(url: string): Promise<HttpResult>;
}

export interface SourceAdapter<F extends Facts = Facts> {
  readonly ecosystem: Ecosystem;
  collect(subject: Subject): Promise<F>;
  /** optional batch warm-up before checking many subjects (e.g. one bulk downloads call) */
  prefetch?(subjects: readonly Subject[]): Promise<void>;
}
