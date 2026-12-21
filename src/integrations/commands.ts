// works out what a shell command would download (installs and clones).
// anything it doesn't recognise is left alone, never blocked.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CLEAN_INSTALL_COMMANDS, depToInput, INSTALL_COMMANDS, installSpecs, specToInput } from './npm-args.js';

export interface InstallTargets {
  /** trueorigin inputs (npm names, pypi:/cargo: specs, github urls) */
  inputs: string[];
  /** a bare `npm install` & co: the targets are whatever package.json lists */
  readsPackageJson: boolean;
}

/** claude code runs commands through bash or powershell (the default on windows) */
export type Dialect = 'bash' | 'powershell';

// (powershell's `& npm i x` works too, since `&` already splits commands)
const PREFIXES = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PYTHONS = new Set(['python', 'python3', 'py']);
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

export function installTargets(line: string, dialect: Dialect = 'bash'): InstallTargets {
  const inputs = new Set<string>();
  let readsPackageJson = false;
  for (const raw of splitCommands(line, dialect)) {
    const argv = stripPrefixes(raw);
    const found = targetsOf(argv);
    if (found === 'package.json') readsPackageJson = true;
    else for (const i of found) inputs.add(i);
  }
  return { inputs: [...inputs], readsPackageJson };
}

/** dependencies a bare install would pull in, as trueorigin inputs */
export async function packageJsonInputs(cwd: string): Promise<string[]> {
  let pkg: Partial<Record<(typeof DEP_FIELDS)[number], Record<string, string>>>;
  try {
    pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
  } catch {
    return [];
  }
  const all = DEP_FIELDS.flatMap((f) => Object.entries(pkg[f] ?? {}).map(([n, r]) => depToInput(n, String(r))));
  return [...new Set(all.filter((x): x is string => !!x))];
}

// splits a command line into simple commands: quotes, escapes, ; && || | & newlines, parens
// and redirections. not a real shell parser ($(...) etc stay plain words), but that's
// enough to spot installs. powershell escapes with a backtick, and a backslash there is
// just a path separator (C:\Program Files\...).
export function splitCommands(line: string, dialect: Dialect = 'bash'): string[][] {
  const esc = dialect === 'powershell' ? '`' : '\\';
  const out: string[][] = [];
  let argv: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let dropNext = false; // the next word is a redirection target, not an argument

  const endWord = () => {
    if (inWord && !dropNext) argv.push(word);
    else if (inWord) dropNext = false;
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    dropNext = false;
    if (argv.length) out.push(argv);
    argv = [];
  };

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === esc && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === esc && i + 1 < line.length) {
      word += line[++i];
      inWord = true;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '>' || ch === '<') {
      // redirections aren't arguments: drop the stream in front (2>, powershell's *>) and the
      // target after (> log.txt, 2>/dev/null, 2>$null). 2>&1 style duplications have no target.
      if (inWord && /^(?:\d+|\*)$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      while ('<>|'.includes(line[i + 1] ?? ' ')) i++;
      if (line[i + 1] === '&') {
        i++;
        while (/[\d-]/.test(line[i + 1] ?? ' ')) i++;
      } else dropNext = true;
    } else if (';|&\n()'.includes(ch)) {
      endCommand();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return out;
}

function stripPrefixes(argv: readonly string[]): string[] {
  let i = 0;
  while (i < argv.length && (PREFIXES.has(argv[i]!) || ENV_ASSIGN.test(argv[i]!))) i++;
  const rest = argv.slice(i);
  // /usr/bin/npm, npm.cmd, pip3.exe -> npm, npm, pip3
  if (rest[0]) rest[0] = rest[0].split(/[\\/]/).pop()!.replace(/\.(?:cmd|exe|bat)$/i, '').toLowerCase();
  return rest;
}

function targetsOf(argv: string[]): string[] | 'package.json' {
  const [tool, sub, ...rest] = argv;
  if (!tool) return [];

  switch (tool) {
    case 'npm':
      if (CLEAN_INSTALL_COMMANDS.has(sub ?? '')) return 'package.json';
      return INSTALL_COMMANDS.has(sub ?? '') ? npmSpecs(rest) : [];
    case 'pnpm':
      if (sub === 'dlx') return npxTarget(rest);
      return sub === 'add' || sub === 'install' || sub === 'i' ? npmSpecs(rest) : [];
    case 'yarn':
      if (sub === undefined || sub === 'install') return 'package.json';
      if (sub === 'dlx') return npxTarget(rest);
      if (sub === 'global' && rest[0] === 'add') return npmSpecs(rest.slice(1));
      return sub === 'add' ? npmSpecs(rest) : [];
    case 'bun':
      return ['add', 'a', 'install', 'i'].includes(sub ?? '') ? npmSpecs(rest) : [];
    case 'npx':
    case 'bunx':
    case 'pnpx':
      return npxTarget(argv.slice(1));
    case 'pip':
    case 'pip3':
    case 'pipx':
      return sub === 'install' ? pipSpecs(rest) : [];
    case 'uv':
      if (sub === 'pip' && rest[0] === 'install') return pipSpecs(rest.slice(1));
      return sub === 'add' ? pipSpecs(rest) : [];
    case 'poetry':
    case 'pdm':
      return sub === 'add' ? pipSpecs(rest) : [];
    case 'cargo':
      return sub === 'add' || sub === 'install' ? cargoSpecs(rest) : [];
    case 'git':
      return sub === 'clone' ? cloneTarget(rest) : [];
    case 'gh':
      return sub === 'repo' && rest[0] === 'clone' && rest[1] ? [rest[1].includes('github.com') ? rest[1] : `github:${rest[1]}`] : [];
    default:
      // python -m pip install ...
      if (PYTHONS.has(tool) && sub === '-m' && (rest[0] === 'pip' || rest[0] === 'pip3')) return targetsOf(['pip', ...rest.slice(1)]);
      return [];
  }
}

function npmSpecs(args: readonly string[]): string[] | 'package.json' {
  const specs = installSpecs(args);
  return specs.length ? specs.map(specToInput).filter((x): x is string => !!x) : 'package.json';
}

// npx [flags] <pkg> [args]. -p/--package names the package explicitly.
const NPX_VALUE_FLAGS = new Set(['-c', '--call']);
function npxTarget(args: readonly string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-p' || a === '--package') return specOrNone(args[i + 1]);
    if (a.startsWith('--package=')) return specOrNone(a.slice('--package='.length));
    if (NPX_VALUE_FLAGS.has(a)) return [];
    if (a.startsWith('-')) continue;
    return specOrNone(a);
  }
  return [];
}
const specOrNone = (s: string | undefined) => (s && specToInput(s) ? [specToInput(s)!] : []);

const PIP_VALUE_FLAGS = new Set([
  '-r', '--requirement', '-c', '--constraint', '-e', '--editable', '-i', '--index-url', '--extra-index-url',
  '-t', '--target', '--prefix', '--root', '-f', '--find-links', '--python', '--group', '--extra', '-G', '--optional', '--source',
]);
// TODO: read -r requirements files
function pipSpecs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      if (PIP_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    const input = pipSpecToInput(a);
    if (input) out.push(input);
  }
  return out;
}

const PEP508 = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:==\s*([0-9][^\s,;*]*)|[<>=!~].*)?$/;
/** requests, requests==2.31.0, requests[socks]>=2, git+https://github.com/x/y -> trueorigin input */
export function pipSpecToInput(spec: string): string | undefined {
  const s = spec.trim();
  if (/github\.com[:/]/i.test(s)) return s.replace(/^git\+/, '').replace(/@[^/]*$/, '');
  if (/[\\/]|^\.|\.(?:whl|zip|tar\.gz|tgz)$/i.test(s)) return undefined; // local paths, archives, other urls
  const m = PEP508.exec(s);
  if (!m) return undefined;
  return m[2] ? `pypi:${m[1]}==${m[2]}` : `pypi:${m[1]}`;
}

const CARGO_VALUE_FLAGS = new Set([
  '--path', '--branch', '--tag', '--rev', '-p', '--package', '-F', '--features', '--rename', '--registry', '--version', '--target', '--root', '--index',
]);
function cargoSpecs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--git') {
      const url = args[++i];
      if (url && /github\.com[:/]/i.test(url)) out.push(url);
      continue;
    }
    if (a.startsWith('-')) {
      if (CARGO_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    // serde@1.0.200 is a requirement, not a pin; only pass full x.y.z versions on, so
    // a req like "1.0" isn't mistaken for a missing version
    const [name, ver] = a.split('@');
    if (!name || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) continue;
    const exact = ver?.replace(/^=/, '');
    out.push(exact && /^\d+\.\d+\.\d+$/.test(exact) ? `cargo:${name}@${exact}` : `cargo:${name}`);
  }
  return out;
}

const GIT_VALUE_FLAGS = new Set([
  '-b', '--branch', '--depth', '-o', '--origin', '--reference', '--separate-git-dir', '-c', '--config', '--filter',
  '-j', '--jobs', '--template', '-u', '--upload-pack', '--shallow-since', '--shallow-exclude',
]);
// TODO: other forges (gitlab, codeberg) once we can check them
function cloneTarget(args: readonly string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      if (GIT_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return /github\.com[:/]/i.test(a) ? [a] : [];
  }
  return [];
}
