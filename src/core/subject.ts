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
};

const CODE_HOSTS = new Set(['gitlab.com', 'bitbucket.org', 'codeberg.org', 'gitea.com', 'git.sr.ht', 'sourceforge.net']);

/** is `name` a valid package name for this registry? anything else from untrusted data gets dropped */
export function validName(ecosystem: PackageEcosystem, name: string): boolean {
  return name.length <= 214 && NAME[ecosystem].test(name);
}

const PREFIX: Record<string, PackageEcosystem> = { npm: 'npm', pypi: 'pypi', pip: 'pypi', cargo: 'cargo', crates: 'cargo', crate: 'cargo' };

/** name[@version], npm:/pypi:/cargo: prefixes, purls, github urls, github:owner/repo */
export function parseSubject(raw: string): Subject {
  const input = raw.trim();
  if (!input) throw new InputError('Empty input');

  if (input.startsWith('pkg:')) return fromPurl(input);

  if (/github\.com[:/]/i.test(input) || input.startsWith('github:')) {
    const repo = parseRepoUrl(input);
    if (!repo) throw new InputError(`Not a valid GitHub repository: ${input}`);
    return { ecosystem: 'github', name: repoSlug(repo), input };
  }

  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?(?:www\.)?([^/:?#]+)/i.exec(input);
  if (url) {
    const host = url[1]!.toLowerCase();
    if (CODE_HOSTS.has(host)) throw new InputError(`Only GitHub repos can be checked right now, ${host} isn't supported yet: ${input}`);
    throw new InputError(`Only packages (npm, PyPI, crates.io) and GitHub repos can be checked right now, not websites: ${input}`);
  }

  const prefix = /^([a-z]+):(.+)$/i.exec(input);
  const eco = prefix && PREFIX[prefix[1]!.toLowerCase()];
  if (prefix && !eco) throw new InputError(`Unknown ecosystem "${prefix[1]}". Use npm:, pypi: or cargo:`);
  return fromSpec(eco ?? 'npm', eco ? prefix[2]! : input, input);
}

function fromSpec(ecosystem: PackageEcosystem, spec: string, input: string): Subject {
  // pypi pins use ==, everything else name@version
  const pin = ecosystem === 'pypi' ? /^(.+?)(?:==|@)(.+)$/.exec(spec) : null;
  const at = spec.lastIndexOf('@');
  const [name, version] = pin ? [pin[1]!, pin[2]!] : at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined];
  if (name.length > 214 || !NAME[ecosystem].test(name)) throw new InputError(`Not a valid ${ecosystem} package name: ${name}`);
  return version ? { ecosystem, name, version, input } : { ecosystem, name, input };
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
  if (type === 'npm' || type === 'pypi' || type === 'cargo') return fromSpec(type, body, input);
  throw new InputError(`Unsupported purl type: ${type}`);
}
