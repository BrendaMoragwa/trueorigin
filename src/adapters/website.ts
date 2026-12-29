// site checks: is this a domain the official project lists as its own?
//
// the site itself is never fetched. its content is whoever owns it to write (a copy of pytorch.org
// links to github.com/pytorch just the same) and it can show us something other than what it shows
// a browser. what counts is the other direction: the project's registry page and repo naming the site.

import { domainToUnicode } from 'node:url';
import { mixesScripts, readsAsLatin, siteNames, subdomainNames, type SuffixList } from '../core/domain.js';
import { isOfficial } from '../core/policy.js';
import { fmtCount, fmtDownloads, perWeek } from '../core/popularity.js';
import { displayPurl, githubPurl, normalizePypi, packagePurl, REGISTRY_LABEL } from '../core/purl.js';
import { repoDisplay } from '../core/repo.js';
import { q } from '../core/sanitize.js';
import { MIN_EDIT_LENGTH, neighbours, typoCandidates } from '../core/similarity.js';
import { InputError, parseSubject } from '../core/subject.js';
import type { Downloads, ListedSite, PackageEcosystem, RepoRef, SiteFacts, SiteProject, SourceAdapter, Subject, Verdict } from '../core/types.js';
import type { DepsDev } from './depsdev.js';
import type { Dns, Rdap } from './dns.js';
import type { GitHubApi, RepoSummary } from './github.js';
import type { NpmRegistry } from './npm.js';
import { normalizeCrate, type PopularLists } from './popular.js';
import type { Registry } from './registries.js';
import { softly } from './soft.js';
import { LOOKALIKE_MIN_WEEKLY } from './stats.js';

// third parties publish pages on these, so the domain says nothing about who's behind a page
const SHARED_HOSTS = new Set([
  'docs.rs', 'npmjs.com', 'pypi.org', 'crates.io', 'nuget.org', 'rubygems.org', 'packagist.org', 'pkg.go.dev', 'readthedocs.org',
  'gitlab.com', 'bitbucket.org', 'codeberg.org', 'sourceforge.net', 'medium.com', 'dev.to', 'substack.com', 'opencollective.com',
  'patreon.com', 'twitter.com', 'x.com', 'youtube.com', 'discord.gg', 'discord.com', 'reddit.com', 'stackoverflow.com',
]);
// for projects found through github rather than a popular package. stars can be bought, but not
// on a repo that's been around for a year without anyone noticing (same bar as repo checks)
const STARRED = 5000;
const ESTABLISHED_DAYS = 365;
// a site has no download count to compare with, so a typo only counts against a giant
const TYPO_MIN_WEEKLY = 1_000_000;
const MAX_PROJECTS = 3;
const DAY = 24 * 60 * 60 * 1000;

type Popular = 'npm' | 'pypi' | 'cargo';
interface Hit {
  registry: Popular;
  name: string;
  downloads: Downloads;
  /** from the site's name (minus decoy words), not a typo of it */
  named: boolean;
}

export class SiteAdapter implements SourceAdapter<SiteFacts> {
  readonly ecosystem = 'site' as const;

  constructor(
    private readonly dns: Dns,
    private readonly rdap: Rdap,
    private readonly deps: DepsDev,
    private readonly gh: GitHubApi,
    private readonly npm: NpmRegistry,
    private readonly popular: PopularLists,
    private readonly registries: Readonly<Record<PackageEcosystem, Registry>>,
    /** the engine itself: --for has to be official before it can vouch for a site */
    private readonly verify: (input: string) => Promise<Verdict>,
  ) {}

  async collect(subject: Subject): Promise<SiteFacts> {
    const host = subject.name;
    const psl = await this.dns.suffixes();
    const site = psl.registrable(host);
    if (!site) throw new InputError(`${host} is a public suffix that anyone can register under, not a site`);

    const errors: string[] = [];
    const soft = softly(errors);
    const unicode = domainToUnicode(host);
    const f: SiteFacts = { kind: 'site', host, site, errors, ...(unicode && unicode !== host && { unicodeHost: unicode }) };
    if (SHARED_HOSTS.has(site)) f.sharedHost = true;
    // the homograph trick: other-script letters that pass for latin, alone or mixed in
    const look = readsAsLatin(domainToUnicode(site));
    if (look && look !== site) f.readsAs = look;
    if (mixesScripts(unicode)) f.mixedScripts = true;

    const [resolves, reg, project] = await Promise.all([
      soft(this.dns.exists(host), 'DNS lookup', undefined),
      // null = the lookup failed, undefined = the tld has no rdap
      soft(this.rdap.lookup(site), 'registration lookup', null),
      subject.for ? this.asked(subject.for, f, psl, soft) : f.sharedHost ? undefined : this.guess(f, psl, soft),
    ]);

    if (resolves !== undefined) f.resolves = resolves;
    if (reg === undefined) f.ageUnknown = 'tld';
    else if (reg === null) f.ageUnknown = 'error';
    else {
      f.registered = reg.registered;
      if (reg.created) {
        f.registeredAt = reg.created.toISOString();
        f.ageDays = Math.max(0, Math.floor((Date.now() - reg.created.getTime()) / DAY));
      }
    }
    if (project) f.project = project;
    f.errors = [...new Set(errors)];
    return f;
  }

  // --for: the package or repo has to check out first, or a typo in it would vouch for a fake
  private async asked(input: string, f: SiteFacts, psl: SuffixList, soft: Soft): Promise<SiteProject | undefined> {
    const s = parseSubject(input);
    if (s.ecosystem === 'site' || s.ecosystem === 'skill') throw new InputError(`--for takes a package or repo, not a ${s.ecosystem}: ${input}`);
    const v = await this.verify(input);
    if (!isOfficial(v.verdict)) {
      f.forRejected = `${displayPurl(v.subject)} isn't official itself: ${v.summary}`;
      return undefined;
    }
    if (s.ecosystem !== 'github') return this.fromPackage(s.ecosystem, s.name, 'asked', psl, soft);
    const [owner = '', repo = ''] = s.name.split('/');
    return this.fromRepo({ owner, repo }, 'asked', psl);
  }

  /** the popular project the site's name points at, preferring one that lists this site */
  private async guess(f: SiteFacts, psl: SuffixList, soft: Soft): Promise<SiteProject | undefined> {
    const site = f.readsAs ?? f.site;
    const label = site.slice(0, site.indexOf('.'));
    const names = [...new Set([...siteNames(label), ...(f.readsAs ? [] : subdomainNames(f.host, f.site))])];
    const how = (name: string): SiteProject['how'] => (!f.readsAs && name === label ? 'same' : 'doctored');

    // the first project that lists any site is the one to compare against; one with no site at all
    // (npm "node" for nodejs.com) only if nothing better turns up
    let first: SiteProject | undefined;
    let bare: SiteProject | undefined;
    const pick = (p: SiteProject | undefined) => {
      if (p?.sites.length) first ??= p;
      else bare ??= p;
      return p?.sites.some((s) => s.site === f.site);
    };
    const tryPackages = async (hits: readonly Hit[]) => {
      for (const h of hits.slice(0, MAX_PROJECTS)) {
        const p = await soft(this.fromPackage(h.registry, h.name, h.named ? how(h.name) : 'doctored', psl, soft, fmtDownloads(h.downloads)), 'registry lookup', undefined);
        if (pick(p)) return p;
      }
      return undefined;
    };

    // a github failure is usually the rate limit, so one try per kind of call
    const github = async (what: string, run: () => Promise<SiteProject | undefined>) => {
      try {
        return await run();
      } catch (e) {
        f.errors.push(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    };

    const hits = await this.popularNamed(label, names, soft);
    const named = await tryPackages(hits.filter((h) => h.named));
    if (named) return named;
    // the github account named like the site: python.org is github.com/python's (cpython lists it),
    // astral.sh is astral-sh's, git-scm.com is git's. one plain api call each, no search
    const word = label.split('-')[0]!; // git-scm -> git
    const logins = [label, `${label}-${site.slice(site.lastIndexOf('.') + 1)}`, ...(word !== label && word.length > 1 ? [word] : [])];
    const byAccount = await github('GitHub lookup', async () => {
      for (const login of logins) {
        const p = await this.fromAccount(login, login === word ? 'doctored' : how(label), f.site, psl);
        if (pick(p)) return p;
      }
      return undefined;
    });
    if (byAccount) return byAccount;
    // nothing in code.visualstudio.com says microsoft/vscode, so find repos that mention the domain.
    // the search only finds the account: the proof is still a website field on an established one
    const byMention = await github('GitHub search', async () => {
      const listing = (await this.gh.mentioning(f.host)).filter((r) => siteOf(psl, r.homepage) === f.site);
      for (const owner of [...new Set(listing.map((r) => r.repo.owner))].slice(0, 2)) {
        const p = await this.fromAccount(owner, 'same', f.site, psl, listing.filter((r) => r.repo.owner === owner));
        if (pick(p)) return p;
      }
      return undefined;
    });
    if (byMention) return byMention;
    // pytorch is "torch" on pypi: the most starred repo with the name covers projects like that.
    // before typos, or pytorch.org would pass for a typo of gpytorch.
    const byName = await github('GitHub search', async () => {
      for (const n of names.slice(0, 2)) {
        const top = (await this.gh.mostStarredNamed(n))[0];
        if (!top || top.stars < STARRED) continue;
        const p = await this.fromRepo(top.repo, how(n), psl, `${fmtCount(top.stars)} stars`);
        if (pick(p)) return p;
      }
      return undefined;
    });
    return byName ?? (await tryPackages(hits.filter((h) => !h.named))) ?? first ?? bare;
  }

  /** popular packages named like the site, or a typo of it, most used first (named ones before typos) */
  private async popularNamed(label: string, names: readonly string[], soft: Soft): Promise<Hit[]> {
    const typos = label.length >= MIN_EDIT_LENGTH ? typoCandidates(label, 100) : [];
    const [npm, pypi, cargo] = await Promise.all([
      soft(this.npm.weeklyDownloads([...names, ...typos]), 'npm downloads lookup', new Map<string, number | undefined>()),
      soft(this.popular.get('pypi'), 'PyPI top list', undefined),
      soft(this.popular.get('cargo'), 'crates.io top list', undefined),
    ]);
    const hits: Hit[] = [];
    const add = (registry: Popular, name: string, count: number | undefined, period: Downloads['period'], named: boolean) => {
      const downloads = { count: count ?? 0, period };
      const floor = named ? LOOKALIKE_MIN_WEEKLY : TYPO_MIN_WEEKLY;
      if (count && perWeek(downloads) >= floor && !hits.some((h) => h.registry === registry && h.name === name)) hits.push({ registry, name, downloads, named });
    };
    for (const n of names) add('npm', n, npm.get(n), 'week', true);
    for (const n of typos) add('npm', n, npm.get(n), 'week', false);
    // python projects often drop the py from the package name: pytorch.org is pypi "torch"
    const unpy = names.flatMap((n) => (/^py[a-z0-9]{3}/.test(n) ? [n.slice(2)] : []));
    for (const [registry, list, norm] of [['pypi', pypi, normalizePypi], ['cargo', cargo, normalizeCrate]] as const) {
      if (!list) continue;
      const spelled = (key: string) => list.names.get(key) ?? key;
      for (const n of registry === 'pypi' ? [...names, ...unpy] : names) add(registry, spelled(norm(n)), list.counts.get(norm(n)), list.period, true);
      for (const n of neighbours(norm(label), list.counts, typos.map(norm))) add(registry, spelled(n), list.counts.get(n), list.period, false);
    }
    return hits.sort((a, b) => Number(b.named) - Number(a.named) || perWeek(b.downloads) - perWeek(a.downloads));
  }

  private async fromPackage(id: PackageEcosystem, name: string, how: SiteProject['how'], psl: SuffixList, soft: Soft, popularity?: string): Promise<SiteProject | undefined> {
    const pkg = await this.registries[id].lookup(name);
    if (!pkg) return undefined;
    const repo = pkg.repos[0];
    const homepage = repo && (await soft(this.repoHomepage(repo), 'repo lookup', undefined));
    const sites = listed(psl, [
      ...(pkg.homepages ?? []).map((url) => [url, `${REGISTRY_LABEL[id]} page`] as const),
      ...(repo && homepage ? [[homepage, repoDisplay(repo)] as const] : []),
    ]);
    return { label: `${REGISTRY_LABEL[id]} ${q(pkg.name)}`, canonical: packagePurl(id, pkg.name), how, sites, ...(popularity && { popularity }) };
  }

  private async fromRepo(r: RepoRef, how: SiteProject['how'], psl: SuffixList, popularity?: string): Promise<SiteProject> {
    return repoProject(r, how, psl, await this.repoHomepage(r), popularity);
  }

  /**
   * an account counts once one of its repos is established. after that any of its repos listing the
   * site speaks for it, since the same owner controls them all (git's site is in git/git-scm.com,
   * not git/git). `also` = repos already in hand, e.g. from a search.
   */
  private async fromAccount(login: string, how: SiteProject['how'], site: string, psl: SuffixList, also: readonly RepoSummary[] = []): Promise<SiteProject | undefined> {
    const repos = [...also, ...(await this.gh.ownedRepos(login))].sort((a, b) => b.stars - a.stars);
    const now = Date.now();
    const flagship = repos.find((r) => r.stars >= STARRED && now - Date.parse(r.createdAt ?? '') >= ESTABLISHED_DAYS * DAY);
    if (!flagship) return undefined;
    const best = repos.find((r) => siteOf(psl, r.homepage) === site) ?? flagship;
    return repoProject(best.repo, how, psl, best.homepage, `${fmtCount(flagship.stars)} stars`);
  }

  // deps.dev has the same field without github's rate limit; github only for repos it hasn't indexed
  private async repoHomepage(r: RepoRef): Promise<string | undefined> {
    const p = await this.deps.project(r).catch(() => undefined);
    if (p) return p.homepage;
    return (await this.gh.repo(r))?.homepage ?? undefined;
  }
}

type Soft = ReturnType<typeof softly>;

const repoProject = (r: RepoRef, how: SiteProject['how'], psl: SuffixList, homepage: string | undefined, popularity?: string): SiteProject => ({
  label: repoDisplay(r),
  canonical: githubPurl(r),
  how,
  sites: homepage ? listed(psl, [[homepage, repoDisplay(r)]]) : [],
  ...(popularity && { popularity }),
});

/** a listed url as [url, registrable site], or undefined for shared hosts and anything that isn't a public web url */
function parseSite(psl: SuffixList, raw: string | undefined): [URL, string] | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); // github's website field often has no scheme
  } catch {
    return undefined;
  }
  const site = psl.registrable(url.hostname);
  return site && !SHARED_HOSTS.has(site) && site !== 'github.com' ? [url, site] : undefined;
}

const siteOf = (psl: SuffixList, raw: string | undefined) => parseSite(psl, raw)?.[1];

/** [url, who lists it] -> sites */
function listed(psl: SuffixList, urls: readonly (readonly [string, string])[]): ListedSite[] {
  const out: ListedSite[] = [];
  for (const [raw, source] of urls) {
    const parsed = parseSite(psl, raw);
    if (!parsed || out.some((o) => o.site === parsed[1] && o.source === source)) continue;
    const [url, site] = parsed;
    out.push({ site, url: `${url.origin}${url.pathname === '/' ? '' : url.pathname}`, source });
  }
  return out;
}
