import { FileCache, MemoryCache, type Cache } from './adapters/cache.js';
import { DepsDev } from './adapters/depsdev.js';
import { Ecosystems } from './adapters/ecosystems.js';
import { GitHubAdapter, GitHubApi } from './adapters/github.js';
import { FetchHttpClient } from './adapters/http.js';
import { NpmRegistry, NpmStats } from './adapters/npm.js';
import { PackageAdapter } from './adapters/package.js';
import { PopularLists } from './adapters/popular.js';
import { CargoSource, ComposerSource, GemSource, NpmSource, PypiSource } from './adapters/registries.js';
import { TopListStats } from './adapters/stats.js';
import { TrueOrigin } from './core/engine.js';
import type { HttpClient } from './core/types.js';

export { TrueOrigin } from './core/engine.js';
export { actionFor, exitCodeFor, type Action, type Mode } from './core/policy.js';
export { displayPurl } from './core/purl.js';
export { InputError, parseSubject } from './core/subject.js';
export type * from './core/types.js';

export interface CreateOptions {
  /** false = memory only */
  cache?: boolean | Cache;
  githubToken?: string;
  http?: HttpClient;
}

export function createTrueOrigin(opts: CreateOptions = {}): TrueOrigin {
  const cache = opts.cache === false ? new MemoryCache() : opts.cache === true || opts.cache === undefined ? new FileCache() : opts.cache;
  const token = opts.githubToken ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const http = opts.http ?? new FetchHttpClient({ cache, ...(token && { githubToken: token }) });

  const npmRegistry = new NpmRegistry(http);
  const deps = new DepsDev(http);
  const gh = new GitHubApi(http);
  const popular = new PopularLists(http);
  const eco = new Ecosystems(http);

  const npm = new NpmSource(npmRegistry, deps);
  const pypi = new PypiSource(http);
  const cargo = new CargoSource(http);

  return new TrueOrigin([
    new PackageAdapter('npm', npm, new NpmStats(npmRegistry), gh, deps),
    new PackageAdapter('pypi', pypi, new TopListStats('pypi', popular, eco), gh, deps),
    new PackageAdapter('cargo', cargo, new TopListStats('cargo', popular, eco), gh, deps),
    new GitHubAdapter(gh, npmRegistry, deps, [npm, pypi, cargo, new GemSource(http), new ComposerSource(http)]),
  ]);
}
