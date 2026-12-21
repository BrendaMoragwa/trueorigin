import type { RegistryId, RepoRef, Subject } from './types.js';

// https://github.com/package-url/purl-spec

const PURL_TYPE: Record<RegistryId, string> = { npm: 'npm', pypi: 'pypi', cargo: 'cargo', gem: 'gem', composer: 'composer' };

export const REGISTRY_LABEL: Record<RegistryId, string> = { npm: 'npm', pypi: 'PyPI', cargo: 'crates.io', gem: 'RubyGems', composer: 'Packagist' };

export function packagePurl(registry: RegistryId, name: string, version?: string): string {
  // purl wants npm scopes as %40 and pypi names normalized
  const n = registry === 'npm' && name.startsWith('@') ? `%40${name.slice(1)}` : registry === 'pypi' ? normalizePypi(name) : name;
  return `pkg:${PURL_TYPE[registry]}/${n}${version ? `@${encodeURIComponent(version)}` : ''}`;
}

export const npmPurl = (name: string, version?: string) => packagePurl('npm', name, version);

export function githubPurl(r: RepoRef): string {
  return `pkg:github/${r.owner}/${r.repo}`;
}

export function toPurl(s: Subject): string {
  if (s.ecosystem !== 'github') return packagePurl(s.ecosystem, s.name, s.version);
  const [owner = '', repo = ''] = s.name.split('/');
  return githubPurl({ owner, repo });
}

/** pkg:npm/axios -> npm:axios, pkg:pypi/requests -> pypi:requests, pkg:github/o/r -> github.com/o/r */
export function displayPurl(purl: string): string {
  const m = /^pkg:([a-z]+)\/(.+)$/.exec(purl);
  if (!m) return purl;
  return m[1] === 'github' ? `github.com/${m[2]}` : `${m[1]}:${decodeURIComponent(m[2]!)}`;
}

// PEP 503 name normalization
export const normalizePypi = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');
