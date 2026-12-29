// works out what a shell command would download (installs, clones, and install scripts it runs).
// anything it doesn't recognise is left alone, never blocked.

import { CLEAN_INSTALL_COMMANDS, INSTALL_COMMANDS, installSpecs, NPM_VALUE_FLAGS, specToInput } from './npm-args.js';

export interface InstallTargets {
  /** trueorigin inputs (npm names, pypi:/cargo: specs, github urls, sites of install scripts) */
  inputs: string[];
  /** a bare `npm install` & co: the targets are whatever package.json lists */
  readsPackageJson: boolean;
  /** `pip install -r <file>`: the targets are in these files (paths as written in the command) */
  requirementFiles: string[];
}

/** claude code runs commands through bash or powershell (the default on windows); cmd for `cmd /c` */
export type Dialect = 'bash' | 'powershell' | 'cmd';

// (powershell's `& npm i x` works too, since `&` already splits commands).
// shell keywords count as prefixes: `if x; then npm i y; fi` splits into "then npm i y"
const PREFIXES = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PYTHONS = new Set(['python', 'python3', 'py']);

/** what `trueorigin <tool> ...` can wrap: everything below except install-package, a powershell cmdlet */
export const INSTALLERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'pnpx', 'skills', 'pip', 'pip3', 'pipx', 'uv', 'uvx', 'poetry', 'pdm', 'cargo', 'dotnet', 'nuget', 'git', 'gh', 'claude', ...PYTHONS]);

export function installTargets(line: string, dialect: Dialect = 'bash'): InstallTargets {
  return merge(splitCommands(line, dialect).map(stripPrefixes));
}

/** same, for one command that's already split into words */
export const commandTargets = (argv: readonly string[]): InstallTargets => merge([stripPrefixes(argv)]);

function merge(commands: string[][]): InstallTargets {
  const t: InstallTargets = { inputs: [], readsPackageJson: false, requirementFiles: [] };
  collect(commands, t, false);
  return { inputs: [...new Set(t.inputs)], readsPackageJson: t.readsPackageJson, requirementFiles: [...new Set(t.requirementFiles)] };
}

// install scripts: curl ... | sh, irm ... | iex, bash <(curl ...), sh -c "$(curl ...)"
const FETCHERS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);

/** a line that might install or download something. cheap, for callers that read whole files a line at a time */
export const MAY_INSTALL = new RegExp(String.raw`(?:^|[^\w-])(?:${[...INSTALLERS, ...FETCHERS].join('|')})(?:\.exe|\.cmd)?\s`, 'i');
const SHELLS = new Map<string, Dialect>([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh'].map((s) => [s, 'bash'] as const),
  ...['iex', 'invoke-expression', 'pwsh', 'powershell'].map((s) => [s, 'powershell'] as const),
  ['cmd', 'cmd'],
]);

// the flag that hands a shell its script: bash -c and combined -lc/-xec, powershell -c/-com/-Command
// (it takes any prefix), cmd /c and /k. powershell's -EncodedCommand is base64 utf-16, so it's decoded.
const SCRIPT_FLAG: Record<Dialect, RegExp> = { bash: /^-[a-z]*c[a-z]*$/, powershell: /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i, cmd: /^\/[ck]$/i };
const ENCODED_FLAG = /^-(?:e|ec|en(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)$/i;

function shellScript(argv: readonly string[], dialect: Dialect): string | undefined {
  for (let i = 1; i < argv.length - 1; i++) {
    const a = argv[i]!;
    if (dialect === 'powershell' && ENCODED_FLAG.test(a)) return decodePowershell(argv[i + 1]!);
    // bash takes one argument as the script; cmd and powershell take the rest of the line
    if (SCRIPT_FLAG[dialect].test(a)) return dialect === 'bash' ? argv[i + 1] : argv.slice(i + 1).join(' ');
  }
  // iex "npm i x": invoke-expression takes the script as its first argument
  return INVOKE_EXPRESSION.has(argv[0]!) && argv[1] && !argv[1].startsWith('-') ? argv[1] : undefined;
}
const INVOKE_EXPRESSION = new Set(['iex', 'invoke-expression']);

function decodePowershell(b64: string): string | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return undefined;
  return Buffer.from(b64, 'base64').toString('utf16le');
}

function collect(commands: readonly string[][], t: InstallTargets, inShell: boolean): void {
  // a shell anywhere in the line may be running what was fetched, so the fetched url counts
  const runs = inShell || commands.some(([tool]) => SHELLS.has(tool ?? ''));
  for (const argv of commands) {
    const tool = argv[0] ?? '';
    const shell = SHELLS.get(tool);
    const script = shell && shellScript(argv, shell);
    if (shell && script) collect(splitCommands(script, shell).map(stripPrefixes), t, true);
    else if (runs && FETCHERS.has(tool)) t.inputs.push(...argv.slice(1).flatMap(scriptSource));
    else {
      const found = targetsOf(argv, t.requirementFiles);
      if (found === 'package.json') t.readsPackageJson = true;
      else t.inputs.push(...found);
    }
  }
}

/** a script url -> what to check: the repo for github-hosted scripts, the site for the rest */
function scriptSource(arg: string): string[] {
  if (!/^https?:\/\//i.test(arg)) return [];
  const gh = /^https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/([\w.-]+)\/([\w.-]+)/i.exec(arg);
  if (gh) return [`https://github.com/${gh[1]}/${gh[2]}`];
  try {
    return [new URL(arg).origin];
  } catch {
    return [];
  }
}

// splits a command line into simple commands: quotes, escapes, ; && || | & newlines, parens
// and redirections. not a real shell parser ($(...) etc stay plain words), but that's
// enough to spot installs. powershell escapes with a backtick, and a backslash there is
// just a path separator (C:\Program Files\...).
export function splitCommands(line: string, dialect: Dialect = 'bash'): string[][] {
  const esc = dialect === 'powershell' ? '`' : dialect === 'cmd' ? '^' : '\\';
  // powershell script blocks: if ($x) { npm i y }. in bash, braces stay words (${VAR}, a{b,c})
  const breaks = dialect === 'powershell' ? ';|&\n(){}' : ';|&\n()';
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
    } else if (breaks.includes(ch)) {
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
  if (rest[0]) rest[0] = toolName(rest[0]);
  return rest;
}

/** /usr/bin/npm, npm.cmd, pip3.exe -> npm, npm, pip3 */
export const toolName = (argv0: string): string => argv0.split(/[\\/]/).pop()!.replace(/\.(?:cmd|exe|bat)$/i, '').toLowerCase();

const PIP_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  '--proxy', '--log', '--cert', '--client-cert', '--cache-dir', '--timeout', '--retries', '--exists-action', '--trusted-host',
  '--python', '--keyring-provider', '--use-feature', '--use-deprecated', '--root-user-action', '--progress-bar', '--resume-retries',
]);
// options a tool takes before its subcommand that have a value: npm --prefix app install x, git -C dir clone
const LEADING_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  npm: NPM_VALUE_FLAGS,
  pnpm: new Set(['-C', '--dir', '--filter', '-F', '--reporter', '--loglevel', '--store-dir', '--workspace-dir']),
  yarn: new Set(['--cwd', '--modules-folder', '--cache-folder', '--registry', '--mutex', '--network-timeout']),
  bun: new Set(['--cwd', '-c', '--config']),
  pip: PIP_GLOBAL_FLAGS,
  pip3: PIP_GLOBAL_FLAGS,
  pipx: new Set(['--python', '--pip-args']),
  uv: new Set(['--directory', '--project', '--config-file', '--cache-dir', '-p', '--python', '--color', '--allow-insecure-host']),
  poetry: new Set(['-C', '--directory', '-P', '--project']),
  pdm: new Set(['-p', '--project', '-c', '--config']),
  cargo: new Set(['--config', '-Z', '--color', '-C']),
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']),
  gh: new Set(['-R', '--repo', '--hostname']),
};

/**
 * where the subcommand can be: past the options in front of it (npm -g install x). an option we
 * don't know may have taken the next word as its value, so the word after that is a candidate too.
 */
function subcommandAt(argv: readonly string[]): number[] {
  const flags = LEADING_VALUE_FLAGS[argv[0]!];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-') || a.startsWith('+')) {
      if (!a.includes('=') && flags?.has(a)) i++;
      continue;
    }
    const prev = argv[i - 1]!;
    const unknownValueFlag = i > 1 && prev.startsWith('--') && !prev.includes('=') && !flags?.has(prev);
    return unknownValueFlag && i + 1 < argv.length ? [i, i + 1] : [i];
  }
  return [argv.length]; // no subcommand: a bare `yarn` installs
}

function targetsOf(argv: string[], reqs: string[]): string[] | 'package.json' {
  const tool = argv[0];
  if (!tool) return [];
  switch (tool) {
    case 'npx':
    case 'bunx':
    case 'pnpx':
      return npxTarget(argv.slice(1));
    case 'uvx':
      return runTarget(argv.slice(1));
    case 'install-package': // visual studio's package manager console
      return nugetInstall(argv.slice(1));
    case 'skills': // the skills cli installed globally
      return skillsTargets(argv.slice(1));
  }
  if (PYTHONS.has(tool)) {
    // python -m pip install ..., with or without interpreter flags in front (python -u -m pip)
    const m = argv.indexOf('-m');
    return m > 0 && (argv[m + 1] === 'pip' || argv[m + 1] === 'pip3') ? targetsOf(['pip', ...argv.slice(m + 2)], reqs) : [];
  }
  for (const at of subcommandAt(argv)) {
    const found = bySubcommand(tool, argv[at], argv.slice(at + 1), reqs);
    if (found === 'package.json' || found.length) return found;
  }
  return [];
}

function bySubcommand(tool: string, sub: string | undefined, rest: string[], reqs: string[]): string[] | 'package.json' {
  switch (tool) {
    case 'npm':
      if (CLEAN_INSTALL_COMMANDS.has(sub ?? '')) return 'package.json';
      if (sub === 'exec' || sub === 'x') return npxTarget(rest);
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
      if (sub === 'x') return npxTarget(rest);
      return ['add', 'a', 'install', 'i'].includes(sub ?? '') ? npmSpecs(rest) : [];
    case 'pip':
    case 'pip3':
      return sub === 'install' ? pipSpecs(rest, reqs) : [];
    case 'pipx':
      if (sub === 'run') return runTarget(rest);
      return sub === 'install' ? pipSpecs(rest, reqs) : [];
    case 'uv':
      if (sub === 'pip' && rest[0] === 'install') return pipSpecs(rest.slice(1), reqs);
      if (sub === 'tool' && rest[0] === 'install') return pipSpecs(rest.slice(1), reqs);
      if (sub === 'tool' && rest[0] === 'run') return runTarget(rest.slice(1));
      return sub === 'add' ? pipSpecs(rest, reqs) : [];
    case 'poetry':
    case 'pdm':
      return sub === 'add' ? pipSpecs(rest, []) : [];
    case 'cargo':
      return sub === 'add' || sub === 'install' ? cargoSpecs(rest) : [];
    case 'dotnet':
      return sub === 'add' ? dotnetAdd(rest) : [];
    case 'nuget':
      return sub === 'install' ? nugetInstall(rest) : [];
    case 'git':
      return sub === 'clone' ? cloneTarget(rest) : [];
    case 'gh':
      if ((sub === 'skill' || sub === 'skills') && (rest[0] === 'install' || rest[0] === 'add')) return ghSkillInstall(rest.slice(1)).inputs;
      return sub === 'repo' && rest[0] === 'clone' && rest[1] ? [rest[1].includes('github.com') ? rest[1] : `github:${rest[1]}`] : [];
    case 'claude':
      if (sub === 'mcp') return mcpAdd(rest);
      return sub === 'plugin' ? marketplaceSource(rest) : [];
    default:
      return [];
  }
}

// ---- mcp servers and plugins, the way claude code's own cli adds them

/** an mcp server as the config files and `claude mcp add-json` write it: a command with args, or a url */
export interface McpServer {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  /** some clients spell the url field differently */
  httpUrl?: unknown;
  serverUrl?: unknown;
}

/** what checking a server comes down to: the package its command runs (npx -y @scope/server, uvx name), or the site it's served from */
export function mcpServerInputs(server: McpServer): string[] {
  if (typeof server.command === 'string') {
    const args = Array.isArray(server.args) ? server.args.filter((a): a is string => typeof a === 'string') : [];
    return commandTargets([server.command, ...args]).inputs;
  }
  const url = [server.url, server.httpUrl, server.serverUrl].find((u): u is string => typeof u === 'string');
  return url ? siteOf(url) : [];
}

/** the site an address is served from. nothing for a local or non-http one: there's nothing to check it against */
function siteOf(url: string): string[] {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? [u.origin] : [];
  } catch {
    return [];
  }
}

// claude mcp add [-t stdio|http|sse] [-s scope] [-e K=V]... [-H header]... <name> [--] <command> [args...]
// claude mcp add -t http <name> <url>; claude mcp add-json <name> '<json>'
const MCP_VALUE_FLAGS = new Set(['-t', '--transport', '-s', '--scope', '-e', '--env', '-H', '--header', '--client-id', '--client-secret', '--callback-port']);
function mcpAdd(args: readonly string[]): string[] {
  const [sub, ...rest] = args;
  if (sub === 'add-json') {
    const json = rest.find((a) => a.trimStart().startsWith('{'));
    try {
      return json ? mcpServerInputs(JSON.parse(json) as McpServer) : [];
    } catch {
      return [];
    }
  }
  if (sub !== 'add') return [];
  let transport = 'stdio';
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') {
      pos.push(...rest.slice(i + 1)); // everything after is the server's own command line
      break;
    }
    const eq = /^--transport=(.+)$/.exec(a);
    if (eq) transport = eq[1]!;
    else if (a === '-t' || a === '--transport') transport = rest[++i] ?? transport;
    else if (a.startsWith('-')) {
      if (MCP_VALUE_FLAGS.has(a)) i++;
    } else pos.push(a);
  }
  const [, ...target] = pos; // the name comes first
  if (!target.length) return [];
  return transport === 'stdio' ? commandTargets(target).inputs : siteOf(target[0]!);
}

// claude plugin marketplace add <owner/repo[@ref] | github url | path>
// claude plugin install <name> --marketplace <the same>
// a plugin install by name alone uses a marketplace that was added already, so the marketplace is the
// thing to check. it goes in as plugin:, read the way a skills repo is. a local folder or another git
// host: nothing we can read
function marketplaceSource(rest: readonly string[]): string[] {
  const named = rest.findIndex((a) => a === '--marketplace' || a.startsWith('--marketplace='));
  const given = named >= 0 ? (rest[named]!.includes('=') ? rest[named]!.slice(rest[named]!.indexOf('=') + 1) : rest[named + 1]) : rest[0] === 'marketplace' && rest[1] === 'add' ? rest.slice(2).find((a) => !a.startsWith('-')) : undefined;
  if (!given) return [];
  if (/github\.com[:/]/i.test(given)) return [`plugin:${given}`];
  // owner/repo, with the branch or tag claude code takes after @ or #
  const short = /^([\w-][\w.-]*\/[\w.-]+?)(?:[@#]([\w.\-/]+))?$/.exec(given);
  return short ? [`plugin:${short[1]}${short[2] ? `@${short[2]}` : ''}`] : [];
}

// uvx [flags] <pkg>[@version] [args], pipx run, uv tool run. --from/--spec names the package explicitly.
const RUN_VALUE_FLAGS = new Set(['--with', '-w', '--with-requirements', '--with-editable', '--python', '-p', '--index', '--index-url', '-i', '--extra-index-url', '--directory', '--cache-dir', '--pip-args']);
function runTarget(args: readonly string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--from' || a === '--spec') return runSpec(args[i + 1]);
    const eq = /^--(?:from|spec)=(.+)$/.exec(a);
    if (eq) return runSpec(eq[1]);
    if (a.startsWith('-')) {
      if (RUN_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return runSpec(a);
  }
  return [];
}
// uvx takes ruff@0.5.0 and ruff@latest; pip specs say ruff==0.5.0
function runSpec(spec: string | undefined): string[] {
  const input = spec && pipSpecToInput(spec.replace(/@latest$/, '').replace(/@(?=\d)/, '=='));
  return input ? [input] : [];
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
    return /^skills(?:@[^/]+)?$/.test(a) ? [...specOrNone(a), ...skillsTargets(args.slice(i + 1))] : specOrNone(a);
  }
  return [];
}
const specOrNone = (s: string | undefined) => (s && specToInput(s) ? [specToInput(s)!] : []);

const PIP_VALUE_FLAGS = new Set([
  '-c', '--constraint', '-e', '--editable', '-i', '--index-url', '--extra-index-url',
  '-t', '--target', '--prefix', '--root', '-f', '--find-links', '--python', '--group', '--extra', '-G', '--optional', '--source',
]);
/** `reqs` collects -r files, which the caller reads (it knows the working directory) */
function pipSpecs(args: readonly string[], reqs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const req = a === '-r' || a === '--requirement' ? args[++i] : /^(?:--requirement=|-r)(.+)$/.exec(a)?.[1];
    if (req) {
      reqs.push(req);
      continue;
    }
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

const NUGET_ID = /^\w[\w.-]{0,99}$/;
const nugetInput = (id: string | undefined, version: string | undefined) =>
  id && NUGET_ID.test(id) ? (version && /^\w[\w.-]*$/.test(version) ? `nuget:${id}@${version}` : `nuget:${id}`) : undefined;
const valueOf = (args: readonly string[], ...flags: string[]) => {
  const i = args.findIndex((a) => flags.includes(a.toLowerCase()));
  return i >= 0 ? args[i + 1] : undefined;
};

// dotnet add [<project>] package <id> [-v|--version <version>]
function dotnetAdd(args: readonly string[]): string[] {
  const at = args.indexOf('package');
  const input = at >= 0 ? nugetInput(args[at + 1], valueOf(args, '-v', '--version')) : undefined;
  return input ? [input] : [];
}

// nuget install <id> [-Version <version>], Install-Package <id> [-Version <version>]
function nugetInstall(args: readonly string[]): string[] {
  const input = nugetInput(args.find((a) => !a.startsWith('-')), valueOf(args, '-version'));
  return input ? [input] : [];
}

const GIT_VALUE_FLAGS = new Set([
  '-b', '--branch', '--depth', '-o', '--origin', '--reference', '--separate-git-dir', '-c', '--config', '--filter',
  '-j', '--jobs', '--template', '-u', '--upload-pack', '--shallow-since', '--shallow-exclude',
]);
// TODO: other forges (gitlab, codeberg) once we can check them. until then only a clone into
// a skills folder is held up: that one is an install
function cloneTarget(args: readonly string[]): string[] {
  const pos: string[] = [];
  let branch: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-b' || a === '--branch') branch = args[i + 1];
    if (a.startsWith('-')) {
      if (GIT_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    pos.push(a);
  }
  const [url, dest] = pos;
  if (!url) return [];
  const github = /github\.com[:/]/i.test(url);
  if (!dest || !SKILLS_DIR.test(dest)) return github ? [url] : [];
  const src = parseSkillSource(url);
  if (src.local) return [];
  return src.slug ? [url, skillInput(src.slug, branch, undefined)] : [...(github ? [url] : []), `skill:${url}`];
}

// ---- skills: npx skills add, gh skill install, git clone into a skills folder

const SKILLS_ADD = new Set(['add', 'a', 'install', 'i']);
// these take several values each (--agent claude-code codex); --rename takes one
const SKILLS_LIST_FLAGS = new Set(['-a', '--agent', '--exclude', '--metadata', '--subagent']);
const VERSION_PIN = /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$|^[0-9a-f]{40}$/i;
const LOCAL = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|~[\\/]|[a-z]:[\\/])/i;

/**
 * a skills source, the way the skills cli reads it: owner/repo[/path][@skill|@pin][#ref[@skill]], urls, folders.
 * no slug and not local: it's somewhere we can't read (another git host, a site's own list of skills)
 */
export interface SkillSource {
  /** owner/repo on github */
  slug?: string;
  ref?: string;
  /** folder in the repo */
  subpath?: string;
  /** skill name */
  filter?: string;
  local?: boolean;
  tree?: boolean;
}

export function parseSkillSource(raw: string): SkillSource {
  if (LOCAL.test(raw)) return { local: true };
  let s = raw.replace(/^github:/i, '');
  let ref: string | undefined;
  let filter: string | undefined;
  const hash = s.indexOf('#');
  if (hash > 0) {
    const frag = s.slice(hash + 1);
    const at = frag.indexOf('@');
    ref = (at < 0 ? frag : frag.slice(0, at)) || undefined;
    filter = at < 0 ? undefined : frag.slice(at + 1) || undefined;
    s = s.slice(0, hash);
  }
  const tree = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)\/tree\/([^/]+)(?:\/(.+?))?\/?$/i.exec(s);
  if (tree) return { slug: `${tree[1]}/${tree[2]}`, ref: tree[3]!, ...(tree[4] && { subpath: tree[4] }), ...(filter && { filter }), tree: true };
  const url = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(s);
  if (url) return { slug: `${url[1]}/${url[2]}`, ...(ref && { ref }), ...(filter && { filter }) };
  if (s.includes(':') || /^[./]/.test(s)) return {};
  const short = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?@(.+)$/.exec(s);
  if (short) {
    const slug = `${short[1]}/${short[2]}`;
    // after the @ is a version or commit when it looks like one, otherwise a skill name
    return !ref && !filter && VERSION_PIN.test(short[3]!) ? { slug, ref: short[3]! } : { slug, ...(ref && { ref }), filter: filter ?? short[3]! };
  }
  const plain = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(.+?))?\/?$/.exec(s);
  if (plain) return { slug: `${plain[1]}/${plain[2]}`, ...(ref && { ref }), ...(plain[3] && { subpath: plain[3] }), ...(filter && { filter }) };
  return {};
}

const skillInput = (slug: string, ref: string | undefined, sel: string | undefined) => `skill:${slug}${ref ? `@${ref}` : ''}${sel ? `#${sel}` : ''}`;

function sourceInputs(src: SkillSource, names: readonly string[], raw: string): string[] {
  // a folder, or a source we can't read: passed on as written, so the check gets to say which.
  // dropping the second kind here is how an install from another host used to go through unchecked
  if (!src.slug) return [`skill:${raw}`];
  const picked = names.filter((n) => n !== '*');
  const narrow = src.subpath && src.filter ? `${src.subpath}/${src.filter}` : (src.filter ?? src.subpath);
  // --skill names are looked for inside the folder the source points at
  return picked.length ? picked.map((n) => skillInput(src.slug!, src.ref, src.subpath ? `${src.subpath}/${n}` : n)) : [skillInput(src.slug, src.ref, narrow)];
}

/** `skills add <source> [--skill a b] [-a agent...]`, args from the subcommand on. at: the source's index in args */
export function skillsInstall(args: readonly string[]): { at: number; source: string; names: string[] } | undefined {
  if (!SKILLS_ADD.has(args[0] ?? '')) return undefined;
  let at = -1;
  const names: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--list' || a === '-l') return undefined; // lists what's there, installs nothing
    const eq = /^(?:--skill|-s)=(.+)$/.exec(a);
    if (eq) names.push(eq[1]!);
    else if (a === '--skill' || a === '-s') while (i + 1 < args.length && !args[i + 1]!.startsWith('-')) names.push(args[++i]!);
    else if (SKILLS_LIST_FLAGS.has(a)) while (i + 1 < args.length && !args[i + 1]!.startsWith('-')) i++;
    else if (a === '--rename') i++;
    else if (!a.startsWith('-') && at < 0) at = i;
  }
  // `skills install` with no source restores the project's skills-lock.json
  return at < 0 ? undefined : { at, source: args[at]!, names };
}

function skillsTargets(args: readonly string[]): string[] {
  const found = skillsInstall(args);
  return found ? sourceInputs(parseSkillSource(found.source), found.names, found.source) : [];
}

const GH_SKILL_FLAGS = new Set(['--agent', '--dir', '--scope', '-a', '-d', '-s']);

/** gh skill install <owner/repo> [skill[@version]] [--pin ref], args after install. pinned: it names a version already */
export function ghSkillInstall(args: readonly string[]): { inputs: string[]; pinned: boolean } {
  const pos: string[] = [];
  let pin: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--pin') pin = args[++i];
    else if (a.startsWith('--pin=')) pin = a.slice(6);
    else if (GH_SKILL_FLAGS.has(a)) i++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  // gh only installs from github, so anything else is a command that fails on its own
  const src = pos[0] ? parseSkillSource(pos[0]) : undefined;
  if (!src?.slug) return { inputs: [], pinned: false };
  const [name, version] = (pos[1] ?? '').split('@');
  return { inputs: [skillInput(src.slug, pin ?? version ?? src.ref, name || src.filter || src.subpath)], pinned: Boolean(pin ?? version) };
}

// a clone into a skills folder is a skill install: git clone <url> .claude/skills/x
const SKILLS_DIR = /(?:^|[\\/])skills(?:[\\/]|$)/i;

const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);

/**
 * the same install, held to the commit that was checked, so what gets installed is what was read:
 * owner/repo -> owner/repo#<commit>, a tree url gets the commit as its ref, gh skill gets --pin.
 * undefined when there's nothing to pin (a local folder, another host, or it's pinned to a commit already).
 */
export function pinSkillInstall(argv: readonly string[], commit: string): string[] | undefined {
  const tool = toolName(argv[0] ?? '');
  if (tool === 'gh' && (argv[1] === 'skill' || argv[1] === 'skills') && (argv[2] === 'install' || argv[2] === 'add')) {
    return ghSkillInstall(argv.slice(3)).pinned ? undefined : [...argv, '--pin', commit];
  }
  let start = tool === 'skills' ? 1 : -1;
  const from = RUNNERS.has(tool) ? 1 : (tool === 'npm' && (argv[1] === 'exec' || argv[1] === 'x')) || ((tool === 'pnpm' || tool === 'yarn') && argv[1] === 'dlx') || (tool === 'bun' && argv[1] === 'x') ? 2 : -1;
  if (from > 0) {
    const pkg = argv.findIndex((a, j) => j >= from && !a.startsWith('-'));
    if (pkg > 0 && /^skills(?:@[^/]+)?$/.test(argv[pkg]!)) start = pkg + 1;
  }
  if (start < 0) return undefined;
  const found = skillsInstall(argv.slice(start));
  const src = found && parseSkillSource(found.source);
  if (!found || !src?.slug || (src.ref && /^[0-9a-f]{40}$/i.test(src.ref))) return undefined;
  const out = [...argv];
  const path = src.subpath ? `/${src.subpath}` : '';
  out[start + found.at] = src.tree ? `https://github.com/${src.slug}/tree/${commit}${path}` : `${src.slug}${path}#${commit}${src.filter ? `@${src.filter}` : ''}`;
  return out;
}
