#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { TrueOrigin } from '../core/engine.js';
import { exitCodeFor } from '../core/policy.js';
import { InputError } from '../core/subject.js';
import { claudeCodeHook, failureOutput, type HookInput } from '../integrations/claude-hook.js';
import { INSTALLERS, toolName } from '../integrations/commands.js';
import { c, formatVerdict } from './format.js';

// everything else loads per command, so the hook doesn't load the engine for every `ls`
const engine = async (cache: boolean): Promise<TrueOrigin> => (await import('../index.js')).createTrueOrigin({ cache });

const HELP = `trueorigin - check that a package or repo is the official source

Usage
  trueorigin check <name|url>...   Verify packages, GitHub repos or websites
  trueorigin scan [path...]        Verify every dependency a project lists (default: this folder)
  trueorigin [--block] <install command>
                                   Verify what it would install, then run it
  trueorigin hook claude-code      Claude Code PreToolUse hook (reads the event on stdin)
  trueorigin mcp                   MCP server over stdio, for Claude, Cursor and other agents

Install commands
  npm, pnpm, yarn, bun, npx        trueorigin npm install axios
  pip, uv, poetry, pdm, pipx       trueorigin pip install requests (or -r requirements.txt)
  python -m pip                    trueorigin py -m pip install requests
  cargo                            trueorigin cargo add serde
  dotnet, nuget                    trueorigin dotnet add package Newtonsoft.Json
  git, gh                          trueorigin git clone https://github.com/axios/axios
  Anything else (npm run, pip list) runs straight through. Without --block, problems are
  printed and the install still runs.

Inputs
  axios, npm:axios                 npm package
  pypi:requests==2.32.3            PyPI package
  cargo:serde                      crates.io crate
  nuget:Newtonsoft.Json@13.0.3     NuGet package
  maven:com.google.guava:guava     Maven Central artifact (group:artifact[@version])
  https://github.com/o/r           any GitHub repo (checked against all of the above,
                                   plus RubyGems and Packagist)
  https://pytorch.org, site:x.dev  a website: is it the one the project itself lists?
                                   add --for pypi:torch to say which project

Scan reads package.json, requirements*.txt, pyproject.toml, Cargo.toml, *.csproj,
packages.config, Directory.Packages.props, pom.xml, build.gradle(.kts) and
gradle/libs.versions.toml. With --lockfile it also reads lockfiles (package-lock.json,
yarn.lock, pnpm-lock.yaml, bun.lock, Cargo.lock, poetry.lock, uv.lock, Pipfile.lock,
packages.lock.json, gradle.lockfile), which list every package at its exact version.

Options
  -q, --quiet   Just the answer, without the evidence
  -d, --details Also show the detailed verdict level
  --json        Machine-readable output, with the detailed verdict levels
  --lockfile    scan: read lockfiles too (slower: every transitive package)
  --for <x>     check: the package or repo a website should belong to
  --block       Stop installs that aren't official or don't exist
  --no-cache    Skip the local cache
  -v, --version
  -h, --help

Answers
  OFFICIAL        this is the real one
  NOT OFFICIAL    a copy, fork, typo or impersonation (shows the real one if known)
  CAN'T CONFIRM   no evidence either way, only use it if you trust the author
  DOESN'T EXIST   no such package (often a made-up or removed name)

Exit codes
  0 official, 2 can't confirm, 3 not official or doesn't exist, 1 error

Environment
  GITHUB_TOKEN           raises GitHub API limits (60 -> 5000 req/h)
  TRUEORIGIN_MODE        set to "block" to make --block the default
  TRUEORIGIN_HOOK_STRICT set to 1 to make the hook ask you about anything it can't confirm (default: a note to Claude)`;

const on = (v: string | undefined): boolean => v === '1' || v?.toLowerCase() === 'true';

const version = (): string => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
};

async function main(argv: string[]): Promise<number> {
  // our flags go before the command, so everything after `pip` (or npm, cargo...) reaches it untouched
  const cmdAt = argv.findIndex((a) => !a.startsWith('-'));
  const globals = cmdAt === -1 ? argv : argv.slice(0, cmdAt);
  const [cmd, ...rest] = cmdAt === -1 ? [] : argv.slice(cmdAt);
  const has = (...f: string[]) => globals.some((g) => f.includes(g));

  if (has('-v', '--version')) return print(version());
  if (!cmd || cmd === 'help' || has('-h', '--help')) return print(HELP);

  const cache = !has('--no-cache');
  switch (cmd) {
    case 'check':
    case 'scan':
      return check(cmd, rest, { json: has('--json'), details: has('-d', '--details'), quiet: has('-q', '--quiet'), cache });
    case 'hook':
      if (rest[0] !== 'claude-code') break;
      // the plugin's "strict" setting reaches hooks as CLAUDE_PLUGIN_OPTION_STRICT
      return hook({ strict: rest.includes('--strict') || on(process.env.TRUEORIGIN_HOOK_STRICT) || on(process.env.CLAUDE_PLUGIN_OPTION_STRICT), cache });
    case 'mcp': {
      const [{ McpServer, serveStdio }, e] = await Promise.all([import('../integrations/mcp.js'), engine(cache)]);
      await serveStdio(new McpServer(e, version()));
      return 0;
    }
    default: {
      if (!INSTALLERS.has(toolName(cmd))) break;
      const [{ guardInstall }, e] = await Promise.all([import('./guard.js'), engine(cache)]);
      return guardInstall(e, [cmd, ...rest], has('--block') || process.env.TRUEORIGIN_MODE === 'block' ? 'block' : 'warn');
    }
  }
  process.stderr.write(`Unknown command: ${[cmd, ...rest.slice(0, 1)].join(' ')}\n\n${HELP}\n`);
  return 1;
}

// always exits 0: exit 2 or a crash would read as a block (or a hook error) to Claude Code.
// the actual decision goes in the JSON on stdout.
async function hook(opts: { strict: boolean; cache: boolean }): Promise<number> {
  let out: string | undefined;
  try {
    const input = JSON.parse(await readStdin()) as HookInput;
    out = await claudeCodeHook(() => engine(opts.cache), input, opts);
  } catch (e) {
    process.stderr.write(`trueorigin hook: ${e instanceof Error ? e.message : String(e)}\n`);
    out = failureOutput(e instanceof Error ? e.message : 'unexpected error', opts);
  }
  if (out) process.stdout.write(`${out}\n`);
  return 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function check(cmd: 'check' | 'scan', argv: string[], defaults: { json: boolean; details: boolean; quiet: boolean; cache: boolean }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      details: { type: 'boolean', short: 'd' },
      quiet: { type: 'boolean', short: 'q' },
      'no-cache': { type: 'boolean' },
      lockfile: { type: 'boolean' },
      for: { type: 'string' },
    },
  });
  const fmt = { evidence: !(defaults.quiet || values.quiet), level: defaults.details || !!values.details };
  const json = defaults.json || !!values.json;
  const e = await engine(defaults.cache && !values['no-cache']);
  if (cmd === 'scan') return (await import('./scan.js')).scan(e, positionals, { ...fmt, json, lockfiles: !!values.lockfile });

  if (!positionals.length) {
    process.stderr.write('Usage: trueorigin check <name|url>...\n');
    return 1;
  }

  const results = await e.verifyMany(positionals, undefined, undefined, values.for ? { for: values.for } : {});

  let code = 0;
  const out: unknown[] = [];
  for (const [idx, r] of results.entries()) {
    if (r instanceof Error) {
      code = Math.max(code, 1);
      const msg = r instanceof InputError ? r.message : `Could not verify ${positionals[idx]}: ${r.message}`;
      if (json) out.push({ input: positionals[idx], error: msg });
      else process.stderr.write(`${c.red('error')} ${msg}\n`);
      continue;
    }
    code = Math.max(code, exitCodeFor(r.verdict));
    if (json) out.push(r);
    else process.stdout.write(`${formatVerdict(r, fmt)}\n\n`);
  }
  if (json) process.stdout.write(`${JSON.stringify(out.length === 1 ? out[0] : out, null, 2)}\n`);
  return code;
}

function print(s: string): number {
  process.stdout.write(`${s}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (e: unknown) => {
    process.stderr.write(`${c.red('error')} ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
