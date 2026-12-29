// the hook's guard on trueorigin's own record of checked skills (skills/seals.ts). a skill that got
// the agent to rewrite or remove the record would never be asked about again, so a command or an
// edit that names it is refused, whatever else it does.
//
// it reads what is written out: the paths in a command once ~ and variables are filled in, what a
// relative path means after a cd, and what a wildcard could match. a path that only exists at run
// time (built inside a script, or from pieces) is nothing a hook can see. seals.ts covers that from
// the other side where it can: a record that was edited, or removed without its key, is noticed the
// next time it is opened.

import { homedir } from 'node:os';
import { recordFiles } from '../skills/seals.js';
import { splitCommands, type Dialect } from './commands.js';

type Env = Readonly<Record<string, string | undefined>>;

interface Guarded {
  /** the folders the record's two files are in */
  dirs: string[];
  /** those folders and the files, for a wildcard to match against */
  targets: string[];
  /** the folders hold windows paths, so /c/users/... in a command is c:/users/... */
  drives: boolean;
}

const CHANGE_DIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'push-location', 'sl']);
const WILDCARD = /[*?[]/;
// $NAME, ${NAME}, $env:NAME, ${env:NAME}, %NAME%
const VARIABLE = /\$\{?(?:env:)?([a-z_][a-z0-9_]*)\}?|%([a-z_][a-z0-9_]*)%/gi;
// in the record's folder, only what is named seals.* is the record. on windows the cache is next to it
const RECORD_NAME = 'seals.';

/** a shell command names the record: written out, behind a variable, relative to a cd, or through a wildcard */
export function commandTouchesRecord(command: string, dialect: Dialect, cwd?: string, files = recordFiles(), env: Env = process.env): boolean {
  const g = guarded(files);
  const fill = filler(env);
  // the whole text first: this is what catches a path inside a quoted script (python -c "...")
  const text = slashed(fill(command), g.drives);
  if (g.dirs.some((dir) => new RegExp(`${escaped(dir)}(?![\\w.-])(?!/(?!${escaped(RECORD_NAME)})[\\w.-])`).test(text))) return true;

  let here = cwd === undefined ? undefined : rooted(slashed(cwd, g.drives), undefined);
  for (const argv of splitCommands(command, dialect)) {
    const words = argv.map((w) => slashed(fill(w.replace(/^--?[\w-]+[=:](?=.)/, '')), g.drives));
    if (CHANGE_DIR.has(words[0] ?? '')) {
      const to = words.slice(1).find((w) => !w.startsWith('-'));
      here = (to && rooted(to, here)) ?? here;
      continue;
    }
    if (words.some((w) => hits(rooted(w, here), g))) return true;
  }
  return false;
}

/** a file the agent is about to write is part of the record */
export function pathTouchesRecord(path: string, cwd?: string, files = recordFiles(), env: Env = process.env): boolean {
  const g = guarded(files);
  const here = cwd === undefined ? undefined : rooted(slashed(cwd, g.drives), undefined);
  return hits(rooted(slashed(filler(env)(path), g.drives), here), g);
}

function guarded(files: { file: string; key: string }): Guarded {
  const drives = [files.file, files.key].some((f) => /^[a-z]:[\\/]/i.test(f));
  const paths = [files.file, files.key].map((f) => rooted(slashed(f, drives), undefined) ?? slashed(f, drives));
  const dirs = [...new Set(paths.map((p) => p.slice(0, p.lastIndexOf('/'))))];
  return { dirs, targets: [...dirs, ...paths], drives };
}

function hits(path: string | undefined, g: Guarded): boolean {
  if (path === undefined) return false;
  if (WILDCARD.test(path)) {
    const pattern = wildcard(path);
    return g.targets.some((t) => pattern.test(t));
  }
  return g.dirs.some((dir) => path === dir || (path.startsWith(`${dir}/`) && path.slice(dir.length + 1).startsWith(RECORD_NAME)));
}

/** ~ and variables filled in from the environment, the way the shell would. a variable that isn't set stays as written */
function filler(env: Env): (text: string) => string {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const vars = new Map<string, string>([['home', home], ['userprofile', home]]);
  for (const [name, value] of Object.entries(env)) if (value) vars.set(name.toLowerCase(), value);
  return (text) => text.replace(VARIABLE, (all: string, a?: string, b?: string) => vars.get((a ?? b ?? '').toLowerCase()) ?? all).replace(/(^|[\s"'`=(:,])~(?=$|[\\/\s"'`])/g, `$1${home}`);
}

// one spelling for paths from either shell: forward slashes, lowercase, and git bash's /c/ as c:/
function slashed(s: string, drives: boolean): string {
  const out = s.replace(/\\/g, '/').toLowerCase();
  return drives ? out.replace(/(^|[\s"'`=(:,])\/([a-z])\/(?=[^/\s])/g, '$1$2:/') : out;
}

/** the path with . and .. worked out, against `base` when it is relative. undefined: relative, and nowhere to start from */
function rooted(path: string, base: string | undefined): string | undefined {
  const full = /^(?:[a-z]:)?\//.test(path) ? path : base === undefined ? undefined : `${base}/${path}`;
  if (full === undefined) return undefined;
  const drive = /^[a-z]:/.exec(full)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of full.slice(drive.length).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `${drive}/${parts.join('/')}`;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** a shell wildcard as a pattern for one whole path. * and ? stop at a slash, as they do in a shell */
function wildcard(path: string): RegExp {
  const body = path.replace(/\[[^\]/]*\]|[*?]|[^*?[]+|\[/g, (piece) => (piece === '*' ? '[^/]*' : piece === '?' ? '[^/]' : piece.length > 1 && piece.startsWith('[') && piece.endsWith(']') ? piece : escaped(piece)));
  return new RegExp(`^${body}$`);
}
