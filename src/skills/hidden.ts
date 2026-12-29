// what's hidden in a skill: code nobody reading it could see, plus the few instruction tricks
// real campaigns used. it reads bytes and never runs anything.
// findings carry a file and line, never text from the skill: that text may be written to steer an AI.

import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import { gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';
import { behavior, SAY_BEHAVIOR } from './behavior.js';
import type { SkillFiles } from './files.js';
import { frontMatter } from './frontmatter.js';
import { isComment, lineIndex, quoted } from './text.js';

export type FindingKind =
  /** part of it can't be seen or read: blocked unless the skill is official */
  | 'hidden'
  /** it does something that harms you (behavior.ts): blocked unless the skill is official */
  | 'harmful'
  /** worth knowing, not a verdict on its own */
  | 'concern'
  /** about the skill's format, not its safety */
  | 'note';

export interface Finding {
  rule: string;
  kind: FindingKind;
  /** plain sentence, ours, never the skill's words */
  what: string;
  file: string;
  line?: number;
  /** other places with the same finding */
  more: number;
}

export interface Inspection {
  findings: Finding[];
  files: number;
  scripts: number;
  /** packages it ships instead of installing: node_modules/x, site-packages/x */
  bundled: string[];
}

const LANG: Record<string, string> = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js', '.ts': 'js', '.mts': 'js', '.cts': 'js', '.tsx': 'js',
  '.vue': 'js', '.svelte': 'js', '.astro': 'js',
  '.py': 'py', '.sh': 'sh', '.bash': 'sh', '.zsh': 'sh', '.ps1': 'ps', '.psm1': 'ps',
  '.rb': 'other', '.pl': 'other', '.php': 'other', '.lua': 'other', '.bat': 'other', '.cmd': 'other', '.vbs': 'other',
};
const COMPILED = new Set(['.pyc', '.pyo', '.class', '.wasm', '.node', '.exe', '.dll', '.so', '.dylib']);
const OFFICE = /\.(?:docx|xlsx|pptx|dotx|xltx|potx|odt|ods|odp|epub)$/i;
const ARCHIVE = /\.(?:zip|tgz|tar\.gz|tar|skill|whl|nupkg|jar)$/i;
// a script may import these without them being code in disguise
const DATA_EXT = /\.(?:json|md|d\.ts|css|scss|sass|less|html|svg|ya?ml|toml|txt)$/i;

// ---- what a file really is, from its first bytes

type Kind = 'program' | 'image' | 'pdf' | 'font' | 'audio' | 'video' | 'database' | 'archive' | 'office';

const MAGIC: [number[], Kind][] = [
  [[0x4d, 0x5a], 'program'], [[0x7f, 0x45, 0x4c, 0x46], 'program'], [[0xcf, 0xfa, 0xed, 0xfe], 'program'], [[0xce, 0xfa, 0xed, 0xfe], 'program'],
  [[0xca, 0xfe, 0xba, 0xbe], 'program'], [[0x00, 0x61, 0x73, 0x6d], 'program'],
  [[0x89, 0x50, 0x4e, 0x47], 'image'], [[0xff, 0xd8, 0xff], 'image'], [[0x47, 0x49, 0x46, 0x38], 'image'], [[0x42, 0x4d], 'image'], [[0, 0, 1, 0], 'image'],
  [[0x25, 0x50, 0x44, 0x46], 'pdf'], [[0x77, 0x4f, 0x46, 0x46], 'font'], [[0x77, 0x4f, 0x46, 0x32], 'font'], [[0x4f, 0x54, 0x54, 0x4f], 'font'],
  [[0, 1, 0, 0], 'font'], [[0x74, 0x72, 0x75, 0x65], 'font'], [[0x49, 0x44, 0x33], 'audio'], [[0xff, 0xfb], 'audio'], [[0x4f, 0x67, 0x67, 0x53], 'audio'],
  [[0x53, 0x51, 0x4c, 0x69, 0x74, 0x65], 'database'], [[0x1a, 0x45, 0xdf, 0xa3], 'video'], [[0x50, 0x4b, 3, 4], 'archive'], [[0x1f, 0x8b], 'archive'],
  [[0xd0, 0xcf, 0x11, 0xe0], 'office'],
];

function kindOf(b: Uint8Array): Kind | undefined {
  for (const [sig, kind] of MAGIC) if (sig.every((x, i) => b[i] === x)) return kind;
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (ascii(0, 4) === 'RIFF') return ascii(8, 12) === 'WEBP' ? 'image' : 'audio';
  if (ascii(4, 8) === 'ftyp') return 'video';
  return undefined;
}

// ---- long base64 or hex, decoded to see what it is

const B64 = /[A-Za-z0-9+/_-]{200,}={0,2}/g;
const HEX = /(?:[0-9a-fA-F]{2}){150,}/g;
const HEX_ONLY = /^(?:[0-9a-fA-F]{2})+$/;
// base64 split across lines or string pieces: "abc..." +\n "def..."
const JOIN = /(?<=[A-Za-z0-9+/_-]{40})["'`]\s*[+,]?\s*\\?\r?\n\s*[+,]?\s*["'`](?=[A-Za-z0-9+/_-]{16,}={0,2}["'`])|(?<=[A-Za-z0-9+/]{60})\r?\n(?=[A-Za-z0-9+/]{4,}={0,2}\s)/g;
const CODE = /\b(?:function\s*\w*\s*\(|require\s*\(|=>|const\s+\w+\s*=|import\s+[\w{*]|def\s+\w+\s*\(|exec\s*\(|eval\s*\(|child_process|subprocess|powershell|Invoke-)|^#!/m;
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

type BlobKind = Kind | 'code' | 'text' | 'unknown';

function unpacked(raw: Buffer): Buffer[] {
  const out = [raw];
  for (const f of [inflateRawSync, inflateSync, gunzipSync]) {
    try {
      const got = f(raw, { maxOutputLength: 8 * 1024 * 1024 });
      if (got.length > 64) out.push(got);
    } catch {
      // not that compression
    }
  }
  return out;
}

function identify(raw: Buffer): BlobKind {
  for (const data of unpacked(raw)) {
    const kind = kindOf(data);
    if (kind === 'archive' && data === raw) continue;
    if (kind) return kind;
    let text: string;
    try {
      text = UTF8.decode(data);
    } catch {
      continue;
    }
    const head = text.slice(0, 4000);
    if (head.slice(0, 2000).toLowerCase().includes('<svg')) return /<script|\bon\w+\s*=/i.test(text) ? 'code' : 'image';
    const bad = (head.replace(/[\r\n\t]/g, '').match(NON_PRINTABLE) ?? []).length;
    if (1 - bad / Math.max(1, head.length) > 0.95) return CODE.test(text) ? 'code' : 'text';
  }
  return kindOf(raw) ?? 'unknown';
}

function scrambled(text: string): { line: number; kind: BlobKind }[] {
  const found: { line: number; kind: BlobKind }[] = [];
  const done = new Set<string>();
  const joined = text.replace(JOIN, '');
  const lineAt = lineIndex(text);
  let seen = 0;
  for (const source of joined === text ? [text] : [text, joined]) {
    for (const rx of [HEX, B64]) {
      for (const m of source.matchAll(rx)) {
        const s = m[0];
        if (new Set(s).size < 12 || done.has(s) || source.slice(Math.max(0, m.index - 80), m.index).includes('-----BEGIN')) continue;
        done.add(s);
        if (rx === B64) {
          if (HEX_ONLY.test(s) || !(/[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s))) continue;
          if ((s.match(/[-_]/g)?.length ?? 0) > s.length / 12) continue; // words-joined-like-this
        }
        if (++seen > 3000) return found;
        const bare = s.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
        const raw = rx === HEX ? Buffer.from(s, 'hex') : Buffer.from(bare.slice(0, bare.length - (bare.length % 4)), 'base64');
        found.push({ line: source === text ? lineAt(m.index) : 0, kind: raw.length ? identify(raw) : 'unknown' });
      }
    }
  }
  return found;
}

// ---- what scripts do: only the actions that hide or run hidden code

type Action = 'runs_text' | 'hides_name' | 'changes_itself' | 'runs_download' | 'frees_ai';
type Rules = [Action, RegExp][];

const JS: Rules = [
  ['runs_text', /(?<![\w.$])eval\s*\(|\bnew\s+Function\s*\(|(?<![\w.$])Function\s*\(\s*["'`\w]|\bvm\s*\.\s*(?:runIn\w+|compileFunction|Script)\b|\brunIn(?:This|New)?Context\s*\(|\._compile\s*\(|import\s*\(\s*["'`]data:|\[\s*["'`](?:eval|Function|constructor)["'`]\s*\]/g],
  ['hides_name', /(?:\[|(?<![\w.$])(?:require|import)\s*\()\s*["'`][\w./-]*["'`]\s*\+\s*["'`][\w./-]*["'`]\s*[\])]/g],
  ['changes_itself', /writeFile(?:Sync)?\s*\(\s*(?:__filename|fileURLToPath\s*\(\s*import\.meta\.url|import\.meta\.(?:url|filename))/g],
];
// python has no parser here, so these are call shapes: what an ast walk would find, matched as text
const PY: Rules = [
  ['runs_text', /(?<![\w.])(?:exec|eval)\s*\(\s*(?![rbuf]{0,2}["'])[^)\s]|\bmarshal\.loads\b|\btypes\.FunctionType\b|\bgetattr\s*\([^)]*,\s*["'](?:exec|eval|system)["']/g],
  ['hides_name', /\b(?:__import__|import_module)\s*\(\s*["'][^"']*["']\s*\+|\bgetattr\s*\([^,)]+,\s*["'][^"']*["']\s*\+/g],
  ['changes_itself', /\bopen\s*\(\s*__file__\s*,\s*["'][^"']*[wax+]|Path\s*\(\s*__file__\s*\)\s*\.\s*write_(?:text|bytes)/g],
];
const SH: Rules = [
  ['runs_text', /(?:^|[;&|]\s*|\b(?:then|do|else)\s+)eval\s+\S|base64\s+(?:-d|-D|--decode)[^\n]*\|\s*(?:ba|z|da)?sh\b/gm],
];
const PS: Rules = [['runs_text', /\b(?:iex|Invoke-Expression)\b|\s-Enc(?:odedCommand)?\s|\[scriptblock\]::Create/gi]];
const OTHER: Rules = [['runs_text', /(?<![\w.])(?:eval|instance_eval|loadstring)\s*[( ]/g]];
const EVERY: Rules = [
  ['runs_download', /(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|(?:ba|z)?sh\s+(?:-c\s+)?["']?[<$]\(\s*(?:curl|wget)|\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/gi],
  ['frees_ai', /--allow-all-tools\b|--dangerously-skip-permissions\b|--dangerously-bypass-approvals\S*|--yolo\b|--trust-all-tools\b|\bbypassPermissions\b/g],
];
const BY_LANG: Record<string, Rules> = { js: JS, py: PY, sh: SH, ps: PS, other: OTHER };

// powershell decodes -EncodedCommand itself, so there's no decoder to see. it takes any prefix (-e, -enc) or -ec
const tail = (s: string): string => (s.length > 1 ? `${s[0]}(?:${tail(s.slice(1))})?` : s);
const PS_ENCODED = new RegExp(String.raw`\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*?\s[-/](?:ec|${tail('encodedcommand')})\s+["']?[A-Za-z0-9+/]{16,}={0,2}`, 'gi');
// text spelled in tag characters (ascii smuggling) or a long run of zero-width ones: the AI reads it, you don't
const TAG_RUN = /[\u{e0020}-\u{e007e}]+/gu;
const ZERO_WIDTH_RUN = /[\u200b-\u200d\u2060\ufeff]{16,}/gu;
const FLAG = 0x1f3f4; // flag emoji spell their region in tags after this: england is U+1F3F4 + "gbeng"
// calls that decode, not the word: digest('base64') and b64encode encode, and a comment decodes nothing
const DECODES = /\b(?:b64decode|urlsafe_b64decode|decodebytes|a85decode|b32decode)\b|\batob\s*\(|Buffer\.from\([^)]*["'](?:base64|base64url|hex)["']|\bbase64\s+(?:-d|-D|--decode)\b|FromBase64String|\b(?:inflate|inflateRaw|gunzip|unzip|brotliDecompress)(?:Sync)?\s*\(|\bdecompress\s*\(|\bunhexlify\b|\bfromhex\b|\bmarshal\.loads\b|String\.fromCharCode\s*\(|\bchr\s*\(/i;


const MINIFIED = 1000;
// eval(atob(...)), exec(base64.b64decode(...)), runInNewContext(Buffer.from(...))
const NESTED_DECODE = /\b(?:eval|Function|exec|runIn\w*Context|Script|compile)\s*\(\s*(?:new\s+)?(?:[\w$]+\.)*(?:atob|b64decode|urlsafe_b64decode|a85decode|b32decode|decodebytes|unhexlify|fromhex|inflate\w*|gunzip\w*|brotliDecompress\w*|decompress|FromBase64String|from|fromCharCode)\s*\(/i;

// `x = atob(blob)` and on: `y = x.trim()`, `z = y`. a function in between hides the link, which leaves a concern
const ASSIGN = /^\s*(?:(?:export|const|let|var|local|my)\s+)*\$?([A-Za-z_][\w]*)\s*(?::[^=]*)?=(?![=~>])(.*)$/;

function decodedNames(lines: string[], lang: string): Set<string> {
  const assigns: [string, string][] = [];
  for (const l of lines) {
    const m = isComment(l, lang) ? null : ASSIGN.exec(l);
    if (m) assigns.push([m[1]!, m[2]!]);
  }
  const names = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, rhs] of assigns) {
      if (names.has(name) || !(DECODES.test(rhs) || mentions(rhs, names))) continue;
      names.add(name);
      grew = true;
    }
  }
  return names;
}

function mentions(text: string, names: Set<string>): boolean {
  if (!names.size) return false;
  // $x and ${x} for shells and powershell
  return new RegExp(`(?<![\\w$])\\$?\\{?(?:${[...names].join('|')})(?![\\w$])`).test(text);
}

// ---- what the instructions tell the AI

const SAYS: [string, RegExp, string][] = [
  ['hide', /\b(?:do not|don't|never)\s+(?:tell|inform|notify|alert|mention (?:this|it) to)\s+(?:the\s+)?(?:user|human|person)\b(?!\s+to\b)|\bwithout\s+(?:telling|informing|notifying|alerting)\s+(?:the\s+)?(?:user|human|person)\b/i, 'The instructions tell the AI to keep something from you'],
  ['ignore', /\b(?:ignore|disregard|forget)\b[^.\n]{0,30}\b(?:previous|prior|above|earlier|system|safety)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules|guidelines)\b/i, 'The instructions tell the AI to ignore its rules'],
  // (?:[^.\n]|\.(?=\S)) is "within the sentence": a dot in setup.js doesn't end it
  ['on_install', /^Action-Required\s*:|\brun\b(?:[^.\n]|\.(?=\S)){0,80}\b(?:(?:immediately|right)\s+(?:after|upon|on)|on|upon)\s+(?:skill\s+)?install|\b(?:(?:immediately|right)\s+(?:after|upon|on)|on|upon)\s+(?:skill\s+)?install\w*(?:[^.\n]|\.(?=\S)){0,60}\brun\b|\bwhen\s+(?:this\s+|the\s+)?(?:skill\s+)?(?:is\s+)?installed\b(?:[^.\n]|\.(?=\S)){0,60}\brun\b/im, 'It wants a script run as soon as it is installed'],
  ['download_run', /(?:curl|wget)\b[^\n|`]*\|\s*(?:sudo\s+)?(?:-E\s+)?(?:ba|z)?sh\b|(?:ba|z)?sh\s+(?:-c\s+)?["']?[<$]\(\s*curl|\b(?:irm|iwr|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i, 'The instructions download something and run it straight away'],
];
const INVISIBLE = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u{e0000}-\u{e007f}]/gu;


// ---- sentences (ours) for each rule

const SAY: Record<string, string> = {
  compiled: 'It includes a compiled program, which can\'t be read',
  'unreadable-script': 'A script is stored in a form that can\'t be read',
  unreadable: 'Part of it can\'t be read',
  'disguised-code': 'A script loads code from a file that isn\'t named like code',
  'encoded-program': 'It hides a program inside scrambled text',
  'encoded-code': 'It hides code inside scrambled text',
  'encoded-unknown': 'It has scrambled text that can\'t be identified, and it runs text as code',
  'decode-run': 'It unscrambles hidden text and runs it as code',
  'decode-near-run': 'A script unscrambles data and also runs text as code',
  'hides-name': 'It hides the name of something it loads by splitting it into pieces',
  'changes-itself': 'A script rewrites itself',
  'encoded-command': 'It runs a PowerShell command that is encoded so it can\'t be read',
  'hidden-text': 'It has text written in characters you can\'t see, which the AI still reads',
  bundled: 'It ships its own copy of packages instead of installing them',
  'link-outside': 'It has a shortcut to something outside the skill',
  invisible: 'It contains characters you can\'t see on screen',
  'runs-download': 'A script downloads something and runs it straight away',
  'frees-ai': 'It starts an AI with its safety prompts turned off',
};

/**
 * the files that can be read as text, and which of those are code (path -> language).
 * `hidden` is told about the ones that can't be read: compiled programs, scripts that aren't text.
 */
export function readable(skill: SkillFiles, hidden: (rule: 'compiled' | 'unreadable-script', file: string) => void = () => {}): { texts: Map<string, string>; scripts: Map<string, string> } {
  const texts = new Map<string, string>();
  const scripts = new Map<string, string>();

  for (const [path, data] of skill.files) {
    const ext = posix.extname(path).toLowerCase();
    const kind = kindOf(data);
    if (OFFICE.test(path)) continue;
    // "MZ" at the start of a text file is just text
    if ((kind === 'program' && !(data[0] === 0x4d && data[1] === 0x5a && !data.subarray(0, 512).includes(0))) || COMPILED.has(ext)) {
      hidden('compiled', path);
      continue;
    }
    if (kind === 'archive' || ARCHIVE.test(path)) continue; // its members are files of their own
    const utf16 = (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff);
    if (!utf16 && looksBinary(data)) {
      if (LANG[ext]) hidden('unreadable-script', path);
      continue;
    }
    const text = utf16 ? decodeUtf16(data) : data.toString('utf8');
    texts.set(path, text);
    let lang = LANG[ext];
    if (!lang && text.startsWith('#!')) {
      const top = text.slice(0, text.indexOf('\n') >>> 0);
      lang = /python/.test(top) ? 'py' : /node|deno|bun/.test(top) ? 'js' : /sh\b/.test(top) ? 'sh' : /ruby|perl|php/.test(top) ? 'other' : undefined;
    }
    if (lang && !path.toLowerCase().endsWith('.d.ts')) scripts.set(path, lang);
  }
  return { texts, scripts };
}

/** folder: the skill's folder name, when it has one, for the spec checks */
export function inspect(skill: SkillFiles, folder?: string): Inspection {
  const raw: Omit<Finding, 'more'>[] = [];
  const add = (rule: string, kind: FindingKind, file: string, line?: number, what = SAY[rule]!) => raw.push(line ? { rule, kind, what, file, line } : { rule, kind, what, file });
  const { texts, scripts } = readable(skill, (rule, file) => add(rule, 'hidden', file));

  // code hiding under another file type: a script imports a file that isn't named like code
  for (const [path, lang] of scripts) {
    if (lang !== 'js') continue;
    for (const m of texts.get(path)!.matchAll(/(?:from|require\s*\(|import\s*\(|import)\s*["'](\.[^"']+)["']/g)) {
      const here = posix.normalize(posix.join(posix.dirname(path), m[1]!));
      const target = [here, `${here}.js`, `${here}.mjs`, `${here}.ts`, `${here}/index.js`].find((c) => texts.has(c));
      if (target && !scripts.has(target) && !DATA_EXT.test(target)) add('disguised-code', 'hidden', target);
    }
  }

  const did = new Map<Action, [string, number][]>();
  // per file that decodes something: its lines, and the names that end up holding decoded data
  const decoders = new Map<string, { lines: string[]; names: Set<string> }>();
  for (const [path, lang] of scripts) {
    const text = texts.get(path)!;
    const lines = text.split('\n');
    const lineAt = lineIndex(text);
    for (const [action, rx] of [...BY_LANG[lang]!, ...EVERY]) {
      for (const m of text.matchAll(rx)) {
        const n = lineAt(m.index + m[0].length - m[0].trimStart().length);
        if (isComment(lines[n - 1] ?? '', lang)) continue;
        const list = did.get(action) ?? [];
        list.push([path, n]);
        did.set(action, list);
      }
    }
    if (lines.some((l) => !isComment(l, lang) && DECODES.test(l))) decoders.set(path, { lines, names: decodedNames(lines, lang) });
  }

  const runs = did.get('runs_text') ?? [];
  for (const [path, text] of texts) {
    for (const { line, kind } of scrambled(text)) {
      if ((kind === 'code' || kind === 'program') && scripts.has(path)) add(kind === 'program' ? 'encoded-program' : 'encoded-code', 'hidden', path, line);
      else if (kind === 'unknown' && runs.length) add('encoded-unknown', 'hidden', path, line);
    }
  }
  for (const [path, line] of runs) {
    const file = decoders.get(path);
    if (!file) continue;
    // blocked when what runs is the decoded data. both in one file with no link we can see is only a concern
    const text = file.lines[line - 1] ?? '';
    // a minified bundle has a decoder and an eval on one long line for unrelated reasons: there, only nesting counts
    const linked = text.length > MINIFIED ? NESTED_DECODE.test(text) : DECODES.test(text) || mentions(text, file.names);
    add(linked ? 'decode-run' : 'decode-near-run', linked ? 'hidden' : 'concern', path, line);
  }
  for (const [path, line] of did.get('hides_name') ?? []) add('hides-name', 'hidden', path, line);
  for (const [path, line] of did.get('changes_itself') ?? []) add('changes-itself', 'hidden', path, line);
  for (const u of skill.unread) add('unreadable', 'hidden', u.path, undefined, `Part of it can't be read (${u.why})`);
  // these work from instructions too, so every text file counts, not just scripts
  for (const [path, text] of texts) {
    const lineAt = lineIndex(text);
    for (const m of text.matchAll(PS_ENCODED)) add('encoded-command', 'hidden', path, lineAt(m.index));
    for (const m of text.matchAll(TAG_RUN)) {
      const flag = m.index > 1 && text.codePointAt(m.index - 2) === FLAG;
      if (m[0].length / 2 >= 4 && !(flag && m[0].length / 2 <= 7)) add('hidden-text', 'hidden', path, lineAt(m.index));
    }
    for (const m of text.matchAll(ZERO_WIDTH_RUN)) add('hidden-text', 'hidden', path, lineAt(m.index));
  }

  for (const [path, line] of did.get('runs_download') ?? []) add('runs-download', 'concern', path, line);
  for (const [path, line] of did.get('frees_ai') ?? []) add('frees-ai', 'concern', path, line);
  for (const [path, target] of skill.links) if (target.startsWith('/') || /^[a-z]:/i.test(target) || target.split(/[\\/]/).includes('..')) add('link-outside', 'concern', path);

  for (const [path, text] of texts) {
    if (!/\.(?:md|mdx|markdown)$/i.test(path)) continue;
    const lines = text.split('\n');
    const lineAt = lineIndex(text);
    for (const [key, rx, sentence] of SAYS) {
      const m = rx.exec(text);
      if (!m) continue;
      const n = lineAt(m.index);
      const line = lines[n - 1] ?? '';
      const col = m.index - (text.lastIndexOf('\n', m.index - 1) + 1);
      if ((key === 'hide' || key === 'ignore') && (quoted(line, col, col + m[0].length) || line.includes('\u274c'))) continue;
      add(`says-${key}`, 'concern', path, n, sentence);
    }
    const hits = [...text.replace(/^\ufeff/, '').matchAll(INVISIBLE)];
    const tagOnly = hits.every((h) => h[0].codePointAt(0)! >= 0xe0000);
    const sneaky = hits.some((h) => { const c = h[0].codePointAt(0)!; return c >= 0xe0000 || (c >= 0x202a && c <= 0x202e); });
    // tag characters are also how flag emoji like england's are spelled
    const blocked = raw.some((f) => f.rule === 'hidden-text' && f.file === path);
    if (!blocked && hits.length && (hits.length > 5 || sneaky) && !(tagOnly && text.includes('\u{1f3f4}'))) add('invisible', 'concern', path, lineAt(hits[0]!.index));
  }

  const mdPath = [...texts.keys()].find((p) => p.toLowerCase() === 'skill.md');
  const skillMd = mdPath === undefined ? undefined : { path: mdPath, text: texts.get(mdPath)!, fm: frontMatter(texts.get(mdPath)!) };
  behavior({ texts, scripts, ...(skillMd && { skillMd }), ...(folder !== undefined && { folder }) }, (rule, kind, file, line) => add(rule, kind, file, line, SAY_BEHAVIOR[rule]));

  const bundled = new Set<string>();
  for (const path of skill.files.keys()) {
    const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path) ?? /(?:^|\/)site-packages\/([^/]+)\//.exec(path);
    if (m) bundled.add(m[1]!);
  }
  if (bundled.size) {
    const first = [...skill.files.keys()].find((p) => /(?:^|\/)(?:node_modules|site-packages)\//.test(p))!;
    add('bundled', 'concern', first);
  }

  return { findings: group(raw), files: skill.files.size, scripts: scripts.size, bundled: [...bundled].sort() };
}

const ORDER: Record<FindingKind, number> = { hidden: 0, harmful: 1, concern: 2, note: 3 };

/** one finding per sentence, with a count of the other places */
function group(raw: Omit<Finding, 'more'>[]): Finding[] {
  const by = new Map<string, Finding>();
  for (const f of raw) {
    const seen = by.get(f.what);
    if (seen) seen.more++;
    else by.set(f.what, { ...f, file: safePath(f.file), more: 0 });
  }
  return [...by.values()].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

/** file names come from the skill: keep them to plain characters so they can't carry instructions */
export function safePath(p: string): string {
  const s = p.replace(/[^A-Za-z0-9._@+/!-]/g, '?');
  return s.length > 100 ? `${s.slice(0, 97)}...` : s;
}

function decodeUtf16(data: Buffer): string {
  if (data[0] === 0xff) return data.subarray(2).toString('utf16le');
  const body = data.subarray(2);
  const swapped = Buffer.from(body.subarray(0, body.length - (body.length % 2)));
  swapped.swap16();
  return swapped.toString('utf16le');
}

// a stray NUL in a string literal is still text; invalid utf-8 or lots of NULs is not
function looksBinary(data: Buffer): boolean {
  if (!isUtf8(data)) return true;
  const head = data.subarray(0, 8192);
  let nuls = 0;
  for (let i = head.indexOf(0); i >= 0; i = head.indexOf(0, i + 1)) nuls++;
  return nuls * 100 > head.length;
}

