import { FileCache, MemoryCache, type Cache } from './adapters/cache.js';
import { DepsDev } from './adapters/depsdev.js';
import { Dns, Rdap } from './adapters/dns.js';
import { Ecosystems } from './adapters/ecosystems.js';
import { GitHubAdapter, GitHubApi } from './adapters/github.js';
import { MavenSource } from './adapters/maven.js';
import { FetchHttpClient } from './adapters/http.js';
import { NpmRegistry, NpmStats } from './adapters/npm.js';
import { NuGetApi, NuGetSource, NuGetStats } from './adapters/nuget.js';
import { PackageAdapter } from './adapters/package.js';
import { PopularLists } from './adapters/popular.js';
import { CargoSource, ComposerSource, GemSource, NpmSource, PypiSource } from './adapters/registries.js';
import { NO_STATS, TopListStats } from './adapters/stats.js';
import { SkillAdapter, SkillIndex } from './adapters/skill.js';
import { SiteAdapter } from './adapters/website.js';
import { TrueOrigin } from './core/engine.js';
import type { HttpClient, Verdict } from './core/types.js';

export { TrueOrigin, type VerifyOptions } from './core/engine.js';
export { actionFor, answerFor, exitCodeFor, stops, type Action, type Answer, type Mode, type Outcome } from './core/policy.js';
export { displayPurl } from './core/purl.js';
export { InputError, parseSubject } from './core/subject.js';
export type * from './core/types.js';

export interface CreateOptions {
  /** false = memory only */
  cache?: boolean | Cache;
  /** raises github's api limit from 60 to 5,000 requests an hour. never read from the environment here */
  githubToken?: string;
  http?: HttpClient;
  /** progress of skill repo downloads, for a terminal to show */
  onDownload?: (repo: string, bytes: number, done: boolean) => void;
}

export function createTrueOrigin(opts: CreateOptions = {}): TrueOrigin {
  const cache = opts.cache === false ? new MemoryCache() : opts.cache === true || opts.cache === undefined ? new FileCache() : opts.cache;
  const rdapHosts = new Set<string>();
  const http = opts.http ?? new FetchHttpClient({ cache, rdapHosts, ...(opts.githubToken && { githubToken: opts.githubToken }) });

  const npmRegistry = new NpmRegistry(http);
  const deps = new DepsDev(http);
  const gh = new GitHubApi(http);
  const popular = new PopularLists(http);
  const eco = new Ecosystems(http);

  const npm = new NpmSource(npmRegistry, deps);
  const pypi = new PypiSource(http);
  const cargo = new CargoSource(http);
  const nugetApi = new NuGetApi(http);
  const nuget = new NuGetSource(nugetApi);
  const maven = new MavenSource(http, deps);

  // the site check verifies --for with the engine it belongs to
  const site = new SiteAdapter(new Dns(http), new Rdap(http, rdapHosts), deps, gh, npmRegistry, popular, { npm, pypi, cargo, nuget, maven }, (i): Promise<Verdict> => engine.verify(i));
  const skills = new SkillAdapter(http, new SkillIndex(http), opts.onDownload);
  const engine: TrueOrigin = new TrueOrigin([
    new PackageAdapter('npm', npm, new NpmStats(npmRegistry, popular), gh, deps),
    new PackageAdapter('pypi', pypi, new TopListStats('pypi', popular, eco), gh, deps),
    new PackageAdapter('cargo', cargo, new TopListStats('cargo', popular, eco), gh, deps),
    new PackageAdapter('nuget', nuget, new NuGetStats(nugetApi), gh, deps),
    new PackageAdapter('maven', maven, NO_STATS, gh, deps),
    new GitHubAdapter(gh, npmRegistry, deps, [npm, pypi, cargo, nuget, maven, new GemSource(http), new ComposerSource(http)]),
    site,
    skills,
  ]);
  return engine;
}
