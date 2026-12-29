import { parseRepoUrl, repoSlug } from './repo.js';
import type { PackageEcosystem, Subject } from './types.js';

export class InputError extends Error {
  override name = 'InputError';
}

// case-insensitive on purpose: old packages like JSONStream still have uppercase names
const NAME: Record<PackageEcosystem, RegExp> = {
  npm: /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i,
  pypi: /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i,
  cargo: /^[a-z][a-z0-9_-]{0,63}$/i,
  nuget: /^\w[\w.-]{0,99}$/,
  // group:artifact
  maven: /^\w[\w.-]*:\w[\w.-]*$/,
};

const CODE_HOSTS = new Set(['gitlab.com', 'bitbucket.org', 'codeberg.org', 'gitea.com', 'git.sr.ht', 'sourceforge.net']);

/** is `name` a valid package name for this registry? anything else from untrusted data gets dropped */
export function validName(ecosystem: PackageEcosystem, name: string): boolean {
  return name.length <= 214 && NAME[ecosystem].test(name);
}

const PREFIX: Record<string, PackageEcosystem> = {
  npm: 'npm',
  pypi: 'pypi',
  pip: 'pypi',
  cargo: 'cargo',
  crates: 'cargo',
  crate: 'cargo',
  nuget: 'nuget',
  dotnet: 'nuget',
  maven: 'maven',
  mvn: 'maven',
};

/** name[@version], npm:/pypi:/cargo:/nuget:/maven: prefixes, purls, github urls, github:owner/repo, site urls */
export function parseSubject(raw: string): Subject {
  const input = raw.trim();
  if (!input) throw new InputError('Empty input');

  if (input.startsWith('pkg:')) return fromPurl(input);
  // before the github check: a skill can be given as a github url
  const skill = /^(skill|plugin):(.+)$/i.exec(input);
  // a plugin marketplace is a repo of skills (and hooks and servers), read the same way
  if (skill) return { ...fromSkill(skill[2]!.trim(), input), ...(skill[1]!.toLowerCase() === 'plugin' && { plugins: true }) };

  if (/github\.com[:/]/i.test(input) || input.startsWith('github:')) {
    const repo = parseRepoUrl(input);
    if (!repo) throw new InputError(`Not a valid GitHub repository: ${input}`);
    return { ecosystem: 'github', name: repoSlug(repo), input };
  }

  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]+@)?([^/:?#]+)/i.exec(input);
  if (url) {
    if (!/^https?$/i.test(url[1]!)) throw new InputError(`Only https:// sites can be checked: ${input}`);
    return fromHost(url[2]!, input);
  }
  // a bare pytorch.org stays an npm name (npm allows dots), so sites need a url or site:
  const site = /^site:(.+)$/i.exec(input);
  if (site) return fromHost(site[1]!.split(/[/?#]/)[0]!, input);

  const prefix = /^([a-z]+):(.+)$/i.exec(input);
  const eco = prefix && PREFIX[prefix[1]!.toLowerCase()];
  if (prefix && !eco) throw new InputError(`Unknown ecosystem "${prefix[1]}". Use npm:, pypi:, cargo:, nuget:, maven:, site:, skill: or plugin:`);
  return fromSpec(eco ?? 'npm', eco ? prefix[2]! : input, input);
}

// only public names: we never fetch the site, but an ip or intranet name has nothing to check against
const PRIVATE_HOST = /^(?:\d+(?:\.\d+){3}|\[.*\])$|^localhost$|\.(?:local|localhost|internal|lan|home|test|example|invalid)$/;

function fromHost(raw: string, input: string): Subject {
  let host: string;
  try {
    host = new URL(`https://${raw}`).hostname.replace(/\.$/, ''); // punycode, lowercase
  } catch {
    throw new InputError(`Not a valid domain: ${input}`);
  }
  if (CODE_HOSTS.has(host.replace(/^www\./, ''))) throw new InputError(`Only GitHub repos can be checked right now, ${host} isn't supported yet: ${input}`);
  if (!host.includes('.') || PRIVATE_HOST.test(host)) throw new InputError(`Only public domain names can be checked: ${input}`);
  return { ecosystem: 'site', name: host, input };
}

function fromSpec(ecosystem: PackageEcosystem, spec: string, input: string): Subject {
  const [name, version] = splitVersion(ecosystem, spec);
  if (!validName(ecosystem, name)) throw new InputError(`Not a valid ${ecosystem} package name: ${name}`);
  return version ? { ecosystem, name, version, input } : { ecosystem, name, input };
}

function splitVersion(ecosystem: PackageEcosystem, spec: string): [string, string | undefined] {
  // pypi pins use ==, maven also takes gradle's group:artifact:version, everything else name@version
  const pin = ecosystem === 'pypi' ? /^(.+?)(?:==|@)(.+)$/.exec(spec) : ecosystem === 'maven' ? /^([^:@]+:[^:@]+)[:@](.+)$/.exec(spec) : null;
  if (pin) return [pin[1]!, pin[2]!];
  const at = spec.lastIndexOf('@');
  return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined];
}

const GIT_REF = /^(?!.*\.\.)(?!\/)[\w.\-/]{1,200}$/;
const SKILL_NAME = /^[\w.\-/@]{1,200}$/;
const TREE_URL = /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/#?]+)(?:\/(?:tree|blob)\/([^/#?]+)(?:\/([^#?]*))?)?\/?$/i;

/**
 * skill:owner/repo[@ref][#skill], skill:https://github.com/owner/repo/tree/ref/path, or skill:./folder.
 * #skill is a name from SKILL.md or a path in the repo. a url on any other host parses too, as a
 * source that can't be read
 */
function fromSkill(spec: string, input: string): Subject {
  if (/^(?:\.{1,2}[\\/]|[\\/]|~[\\/]|[a-z]:[\\/])/i.test(spec) || spec === '.') return { ecosystem: 'skill', name: spec, local: true, input };

  const tree = TREE_URL.exec(spec);
  // the user@ of git@github.com:owner/repo isn't the @ref
  const [, repoPart, ref, skill] = tree ?? /^((?:[\w.-]+@[\w.-]+:)?[^@#]+)(?:@([^#]+))?(?:#(.+))?$/.exec(spec) ?? [];
  const repo = repoPart && parseRepoUrl(repoPart);
  if (!repo) {
    // the skills cli also installs from other git hosts and from a site's own list. we can't read
    // those, and saying so is a result, not a typo
    const host = remoteHost(spec);
    if (host && host !== 'github.com') return { ecosystem: 'skill', name: host, elsewhere: true, input };
    throw new InputError(`Not a valid skill source: ${input}. Use skill:owner/repo, skill:owner/repo#skill-name or skill:./folder`);
  }
  if (ref && !GIT_REF.test(ref)) throw new InputError(`Not a valid git ref: ${ref}`);
  const sel = skill?.replace(/\/?SKILL\.md$/i, '').replace(/\/+$/, '');
  if (sel && !SKILL_NAME.test(sel)) throw new InputError(`Not a valid skill name or path: ${sel}`);
  return { ecosystem: 'skill', name: repoSlug(repo), input, ...(ref && { version: ref }), ...(sel && { skill: sel }) };
}

/** the host of a url, a git address (git@host:path) or a bare domain, lowercased */
function remoteHost(source: string): string | undefined {
  const scp = /^[\w.-]+@([\w.-]+):/.exec(source);
  if (scp) return scp[1]!.toLowerCase();
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(source) ? source : /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/:?#]|$)/i.test(source) ? `https://${source}` : undefined;
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}

function fromPurl(input: string): Subject {
  const m = /^pkg:([a-z]+)\/(.+)$/i.exec(input);
  const type = m?.[1]?.toLowerCase();
  if (!m?.[2] || !type) throw new InputError(`Invalid purl: ${input}`);
  const body = decodeURIComponent(m[2].split(/[?#]/)[0] ?? '');
  if (type === 'github') {
    const repo = parseRepoUrl(body.split('@')[0] ?? '');
    if (!repo) throw new InputError(`Invalid GitHub purl: ${input}`);
    return { ecosystem: 'github', name: repoSlug(repo), input };
  }
  if (type === 'maven') return fromSpec('maven', body.replace('/', ':'), input); // pkg:maven/group/artifact@version
  if (type === 'npm' || type === 'pypi' || type === 'cargo' || type === 'nuget') return fromSpec(type, body, input);
  throw new InputError(`Unsupported purl type: ${type}`);
}
