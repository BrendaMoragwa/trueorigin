import type { RegistryId, RepoRef, Subject } from './types.js';

// https://github.com/package-url/purl-spec

const PURL_TYPE: Record<RegistryId, string> = { npm: 'npm', pypi: 'pypi', cargo: 'cargo', nuget: 'nuget', maven: 'maven', gem: 'gem', composer: 'composer' };

export const REGISTRY_LABEL: Record<RegistryId, string> = {
  npm: 'npm',
  pypi: 'PyPI',
  cargo: 'crates.io',
  nuget: 'NuGet',
  maven: 'Maven Central',
  gem: 'RubyGems',
  composer: 'Packagist',
};

export function packagePurl(registry: RegistryId, name: string, version?: string): string {
  // purl wants npm scopes as %40, pypi names normalized, and maven's group:artifact as group/artifact
  const n =
    registry === 'npm' && name.startsWith('@') ? `%40${name.slice(1)}` : registry === 'pypi' ? normalizePypi(name) : registry === 'maven' ? name.replace(':', '/') : name;
  return `pkg:${PURL_TYPE[registry]}/${n}${version ? `@${encodeURIComponent(version)}` : ''}`;
}

export const npmPurl = (name: string, version?: string) => packagePurl('npm', name, version);

export function githubPurl(r: RepoRef): string {
  return `pkg:github/${r.owner}/${r.repo}`;
}

// purl has no type for websites, so a site is just its url (displayPurl leaves it alone)
export const sitePurl = (host: string) => `https://${host}`;

export function toPurl(s: Subject): string {
  if (s.ecosystem === 'site') return sitePurl(s.name);
  // no purl type for skills either: the input form, normalized
  if (s.ecosystem === 'skill') {
    const kind = s.plugins ? 'plugin' : 'skill';
    return s.local ? `${kind}:${s.name}` : `${kind}:${s.name}${s.version ? `@${s.version}` : ''}${s.skill ? `#${s.skill}` : ''}`;
  }
  if (s.ecosystem !== 'github') return packagePurl(s.ecosystem, s.name, s.version);
  const [owner = '', repo = ''] = s.name.split('/');
  return githubPurl({ owner, repo });
}

/** pkg:npm/axios -> npm:axios, pkg:maven/g/a -> maven:g:a, pkg:github/o/r -> github.com/o/r */
export function displayPurl(purl: string): string {
  const m = /^pkg:([a-z]+)\/(.+)$/.exec(purl);
  if (!m) return purl;
  if (m[1] === 'github') return `github.com/${m[2]}`;
  const body = decodeURIComponent(m[2]!);
  return `${m[1]}:${m[1] === 'maven' ? body.replace('/', ':') : body}`;
}

// PEP 503 name normalization
export const normalizePypi = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');
