// maven central. maven-metadata.xml for versions (a static file, always current), deps.dev for
// source links and dates since it follows parent poms, and the pom itself when deps.dev lags.
// central publishes no download numbers, so there's no typo check (see NO_STATS).

import { NOT_THE_PROJECT, pomCoordinates, xmlTag } from '../core/pom.js';
import type { HttpClient } from '../core/types.js';
import type { DepsDev } from './depsdev.js';
import { HttpError } from './http.js';
import { reposFrom, type Registry, type RegistryPackage } from './registries.js';

const CENTRAL = 'https://repo1.maven.org/maven2';
// group:artifact, or just a group (what a gradle build declares)
const COORDINATES = /^\w[\w.-]*(?::\w[\w.-]*)?$/;

const group = (coords: string) => coords.split(':')[0];

/**
 * GROUP=com.squareup.retrofit2 in gradle.properties, or `group = "org.springframework"` in a build
 * script. only quoted values count there: `group = JavaBasePlugin.DOCUMENTATION_GROUP` is code.
 */
function gradleGroup(text: string, path: string): string | undefined {
  if (path.endsWith('gradle.properties')) return /^\s*(?:GROUP|group)\s*=\s*([\w.-]+)\s*$/m.exec(text)?.[1];
  return /^\s*group\s*=?\s*["']([\w.-]+)["']/m.exec(text)?.[1];
}

export class MavenSource implements Registry {
  readonly id = 'maven' as const;
  readonly manifest = 'pom.xml';
  readonly nestedManifest = false;
  readonly languages = ['java', 'kotlin', 'scala', 'groovy', 'clojure'];
  constructor(
    private readonly http: HttpClient,
    private readonly deps: DepsDev,
  ) {}

  manifestPaths = () => ['pom.xml', 'build.gradle.kts', 'build.gradle', 'gradle.properties'];
  claimedName = (text: string, path = 'pom.xml') => {
    const c = path.endsWith('pom.xml') ? pomCoordinates(text) : gradleGroup(text, path);
    return c && COORDINATES.test(c) ? c : undefined;
  };
  // a repo builds many artifacts under one group, so the group is what has to agree
  same = (a: string, b: string) => group(a) === group(b);

  async lookup(name: string, version?: string): Promise<RegistryPackage | undefined> {
    const meta = await this.metadata(name);
    if (!meta) return undefined;
    const { base, artifact: a, versions, release } = meta;
    const found = version && versions.includes(version);
    const resolved = found ? version : (release ?? versions.at(-1));
    if (!resolved) return undefined;

    // a version deps.dev hasn't indexed yet (or a deps.dev outage) falls back to the pom's own <scm>
    const links = await this.deps.sourceLinks('maven', name, resolved).catch(() => undefined);
    let urls = links?.urls ?? [];
    if (!reposFrom(urls).length) {
      const pom = await this.text(`${base}/${resolved}/${a}-${resolved}.pom`);
      const scm = pom && /<scm>([\s\S]*?)<\/scm>/.exec(pom)?.[1];
      const fromPom = [scm && xmlTag(scm, 'url'), scm && xmlTag(scm, 'connection')?.replace(/^scm:git:/, ''), pom && xmlTag(pom.replace(NOT_THE_PROJECT, ''), 'url')];
      urls = [...urls, ...fromPom.filter((u): u is string => !!u)];
    }
    const repos = reposFrom(urls);
    return {
      name,
      version: resolved,
      ...(version && !found && { versionMissing: true }),
      repos,
      // apache and others host their source outside github; say where instead of "none declared"
      ...(!repos.length && urls[0] && { rawRepo: urls[0] }),
      ...(links?.publishedAt && { released: links.publishedAt }),
    };
  }

  // central has no download numbers, so every artifact gets this check. the first version's date is one
  // small request; deps.dev's whole version list (the usual way) runs to hundreds of KB for big artifacts.
  async created(name: string): Promise<Date | undefined> {
    const first = (await this.metadata(name))?.versions[0];
    return (first && (await this.deps.publishedAt('maven', name, first))) || (await this.deps.releases('maven', name))?.first;
  }

  /** maven-metadata.xml, versions oldest first. the same url as lookup's, so usually cached */
  private async metadata(name: string) {
    const [g, artifact] = name.split(':');
    if (!g || !artifact || !COORDINATES.test(name)) return undefined;
    const base = `${CENTRAL}/${g.replace(/\./g, '/')}/${artifact}`;
    const xml = await this.text(`${base}/maven-metadata.xml`);
    if (!xml) return undefined;
    const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]!.trim());
    // || not ??: an empty <release></release> has to fall through too
    const release = xmlTag(xml, 'release') || xmlTag(xml, 'latest') || undefined;
    return { base, artifact, versions, release };
  }

  private async text(url: string): Promise<string | undefined> {
    const res = await this.http.get(url);
    if (res.status === 404) return undefined;
    if (res.status !== 200) throw new HttpError(`repo1.maven.org returned ${res.status}`, res.status);
    return res.body;
  }
}
