// what a skill can get to: the web addresses it names, what its commands install, the scripts it
// ships, and whether it touches the network, other programs or saved logins. none of this is a
// verdict, and most skills have plenty of it. it's kept so an update can be described by what it
// adds. wording can change in a thousand harmless ways, but a payload has to come from somewhere
// and go somewhere, and that part shows up here.

import { NETWORK, PERSISTS, PRIVILEGE, SECRETS } from './behavior.js';
import { fencedLines, isComment, lineIndex } from './text.js';

export type ReachKind = 'host' | 'install' | 'script' | 'uses' | 'does';

export interface Reach {
  kind: ReachKind;
  /** a host, an install target, a script's path, a library a script loads, or a Does */
  value: string;
  /** the first place it shows up, a script before a document */
  file: string;
  line?: number;
  /**
   * only the instructions mention it. the agent would have to act on it with its own tools, where the
   * install check sees it. a script that does the same runs with nobody watching.
   */
  docsOnly?: true;
}

/**
 * values of a 'does': a script talks to the network, a script runs other programs, the skill
 * mentions where saved logins are kept, sets something to run again later, touches admin rights
 */
export type Does = 'network' | 'programs' | 'logins' | 'startup' | 'admin';

const LABEL = String.raw`[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?`;
// scheme://host, with or without a login in front. a host built from a variable matches nothing: DOES.network covers those
const URL_HOST = new RegExp(String.raw`\b[a-z][a-z0-9+.-]{1,15}:\/\/(?:[^\s\/@"'\x60<>()\\]{1,80}@)?((?:${LABEL}\.)+[a-z][a-z0-9-]{1,23}|(?:\d{1,3}\.){3}\d{1,3})(?![a-z0-9-])`, 'gi');
// git@host:owner/repo, and a bare address with a port
const OTHER_HOST = new RegExp(String.raw`\b[\w.-]{1,40}@((?:${LABEL}\.)+[a-z]{2,24}):[\w~.\/-]|\b((?:\d{1,3}\.){3}\d{1,3}):\d{2,5}\b`, 'gi');
// names that can't leave the machine, and the ones set aside for documentation (rfc 2606, rfc 6761)
const NOWHERE = /^(?:localhost|(?:.*\.)?(?:localhost|local|test|example|invalid)|(?:.*\.)?example\.(?:com|net|org)|127(?:\.\d{1,3}){3}|0\.0\.0\.0)$/;

const CODE_SPAN = /`([^`\n]+)`/g;
const STRING = /(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const PROMPT = /^\s*(?:[$>#%]\s+|PS\s[^>]*>\s*)/;
// `npm i x  # only for http` would install "only", "for" and "http"
const TRAILING_COMMENT = /\s#\s.*$/;
const RUNS_PROGRAMS: Record<string, RegExp> = {
  py: /\bsubprocess\b|\bos\.(?:system|popen|exec[lv]p?e?|spawn[lv]p?e?)\s*\(|\bpty\.spawn\s*\(/,
  js: /\bchild_process\b|\b(?:execSync|execFileSync|spawnSync)\s*\(|\bBun\.(?:spawn|\$)|\bDeno\.(?:run|Command)\b/,
  ps: /\bStart-Process\b|\bInvoke-Expression\b|\biex\b/i,
  other: /\bsystem\s*\(|\bshell_exec\s*\(|\bproc_open\s*\(|\bio\.popen\s*\(|\bos\.execute\s*\(/,
};
// the libraries a script loads say what it's able to do: socket, subprocess, ctypes, a keychain reader
const LOADS: Record<string, RegExp> = {
  py: /^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import\b|import\s+([A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*))|\b(?:__import__|import_module)\s*\(\s*["']([\w.]+)["']/g,
  js: /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)|\bfrom\s+["']([^"'\n]+)["']|\bimport\s*\(?\s*["']([^"'\n]+)["']/g,
};
const MARKDOWN = /\.(?:md|mdx|markdown)$/i;
const DOCS = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
// a made-up name in an example: <package>, {service}-server, $NAME
const PLACEHOLDER = /[<>{}$*]|^[^A-Za-z0-9@]/;

/**
 * reads a command line for what it would install or download and run. the parser lives with the
 * hook (integrations/commands.ts), so it's handed in here.
 */
export interface Installs {
  /** cheap test for "this line may hold an install command" */
  maybe: RegExp;
  targets(command: string, powershell: boolean): string[];
}

/** every distinct thing the skill can reach, with the first place each one appears */
export function reachOf(texts: ReadonlyMap<string, string>, scripts: ReadonlyMap<string, string>, installs: Installs): Reach[] {
  const seen = new Map<string, Reach>();
  const add = (kind: ReachKind, value: string, file: string, line?: number) => {
    const key = `${kind}:${value}`;
    const docsOnly = !scripts.has(file) && DOCS.test(file);
    const had = seen.get(key);
    if (!had || (had.docsOnly && !docsOnly)) seen.set(key, { kind, value, file, ...(line && { line }), ...(docsOnly && { docsOnly }) });
  };

  for (const path of scripts.keys()) add('script', path, path);

  for (const [path, text] of texts) {
    const lineAt = lineIndex(text);
    for (const rx of [URL_HOST, OTHER_HOST]) {
      for (const m of text.matchAll(rx)) {
        const host = (m[1] ?? m[2])!.toLowerCase();
        if (!NOWHERE.test(host)) add('host', host, path, lineAt(m.index));
      }
    }
    for (const [what, rx] of [['logins', SECRETS], ['startup', PERSISTS], ['admin', PRIVILEGE]] as const satisfies readonly (readonly [Does, RegExp])[]) {
      const m = rx.exec(text);
      if (m) add('does', what, path, lineAt(m.index));
    }

    const lang = scripts.get(path);
    const lines = text.split('\n');
    const fenced = lang === undefined && MARKDOWN.test(path) ? fencedLines(text) : undefined;
    let network = lang === undefined;
    let programs = lang === undefined || !RUNS_PROGRAMS[lang];
    lines.forEach((line, i) => {
      if (lang !== undefined) {
        if (isComment(line, lang)) return;
        for (const m of LOADS[lang] ? line.matchAll(LOADS[lang]) : []) {
          for (const name of (m[1] ?? m[2] ?? m[3])!.split(',')) {
            const library = libraryOf(name.trim(), lang);
            if (library) add('uses', `${lang}:${library}`, path, i + 1);
          }
        }
        if (!network && NETWORK.test(line)) {
          add('does', 'network', path, i + 1);
          network = true;
        }
        if (!programs && RUNS_PROGRAMS[lang]!.test(line)) {
          add('does', 'programs', path, i + 1);
          programs = true;
        }
      }
      if (!installs.maybe.test(line)) return;
      for (const command of commands(line, lang, fenced?.has(i + 1) === true)) {
        for (const target of installs.targets(command, lang === 'ps')) if (!PLACEHOLDER.test(target)) add('install', target, path, i + 1);
      }
    });
  }
  return [...seen.values()];
}

/** `os.path` is os, `lodash/fp` is lodash, `@scope/pkg/sub` is @scope/pkg. a path is the skill's own file, which the script list covers */
function libraryOf(name: string, lang: string): string | undefined {
  if (/^[./]/.test(name)) return undefined;
  if (lang === 'py') return name.split('.')[0];
  return /^(?:@[\w.-]+\/)?[\w.-]+/.exec(name.replace(/^node:/, ''))?.[0];
}

/**
 * the parts of a line that are commands. prose is left out on purpose: "run npm install the usual way"
 * would install "the", "usual" and "way".
 */
function commands(line: string, lang: string | undefined, fenced: boolean): string[] {
  if (lang === 'sh' || lang === 'ps') return [line.replace(TRAILING_COMMENT, '')];
  if (fenced) return [line.replace(PROMPT, '').replace(TRAILING_COMMENT, '')];
  if (lang === undefined && line.includes('`')) return [...line.matchAll(CODE_SPAN)].map((m) => m[1]!.replace(PROMPT, ''));
  // other languages and config files hold commands in strings: subprocess.run("pip install x")
  return [...line.matchAll(STRING)].map((m) => m[2]!);
}
