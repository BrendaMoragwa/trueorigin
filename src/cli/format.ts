import { answerFor, byRisk, isOfficial, type Answer, type Outcome } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import type { CheckResult, Evidence, SkillRow, Verdict } from '../core/types.js';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = { red: paint(31), green: paint(32), yellow: paint(33), dim: paint(2), bold: paint(1) };

// most people only want "is this the real one?", so the default output is one short answer.
// the six detailed levels stay in --details and --json.
const COLOR: Record<Answer, (s: string) => string> = {
  OFFICIAL: c.green,
  "CAN'T CONFIRM": c.yellow,
  'NOT OFFICIAL': c.red,
  "DOESN'T EXIST": c.red,
  BLOCKED: c.red,
  'NOT CHECKED': c.red,
};

// plain ascii words, not symbols: they line up, survive any terminal font, CI log or agent,
// and still read fine with NO_COLOR
const TAG: Record<CheckResult, string> = {
  pass: c.green('ok  '),
  fail: c.red('fail'),
  warn: c.yellow('warn'),
  info: c.dim('info'),
};

export function label(r: Outcome): string {
  const answer = answerFor(r);
  return COLOR[answer](c.bold(answer));
}

export interface FormatOptions {
  /** the evidence lines. on by default: they're why people can trust the answer */
  evidence?: boolean;
  /** the detailed level, e.g. "(likely official, moderate)" */
  level?: boolean;
  /** where it came from, e.g. the manifest file in a scan */
  from?: string;
  /** terminal width, for wrapping table rows. none: don't wrap */
  width?: number;
}

export function formatVerdict(v: Verdict, { evidence = true, level = false, from, width = process.stdout.isTTY ? process.stdout.columns : undefined }: FormatOptions = {}): string {
  const lvl = level ? c.dim(`  (${v.verdict.toLowerCase().replace('_', ' ')}, ${v.strength})`) : '';
  const src = from ? c.dim(`  in ${from}`) : '';
  const head = `${label(v)}  ${c.bold(displayPurl(v.subject))}${src}${lvl}`;
  // a repo of skills reads better as a table. the file-and-line evidence is long there, so it waits for --details
  if (evidence && v.skills && v.skills.length > 1) {
    // a marketplace is judged by who publishes it, and no row of the table says that
    const about = v.subject.startsWith('plugin:') ? [...wrap(v.summary, width ? width - 3 : Infinity).map((l) => `  ${l}`), ''] : [];
    return [head, ...about, ...skillTable(v, v.skills, level, width)].join('\n');
  }
  if (evidence && v.parts) return [head, '', ...partRows(v.parts, width), ...(level ? ['', ...v.evidence.flatMap((e) => evidenceLine(e, width))] : [])].join('\n');
  const lines = [head, ...wrap(v.summary, width ? width - 3 : Infinity).map((l) => `  ${l}`)];
  if (v.caution) lines.push(...wrap(`Note: ${v.caution}`, width ? width - 3 : Infinity).map((l) => `  ${l}`));
  if (v.canonical) lines.push(`  ${c.bold('Official source:')} ${displayPurl(v.canonical)}`);
  if (evidence) for (const e of v.evidence) lines.push(...evidenceLine(e, width));
  return lines.join('\n');
}

const MAX_ROWS = 20;
const MAX_NAME = 36;
// a run of the same answer for the same reason folds into one row past this
const FOLD = 3;

type Row = SkillRow & { folded?: true };

function skillTable(v: Verdict, skills: SkillRow[], details: boolean, width?: number): string[] {
  const sorted = [...skills].sort((a, b) => byRisk(a, b) || a.name.localeCompare(b.name));

  // fold same answer + same reason. a folded row goes after the single rows it ranks with
  const groups = new Map<string, SkillRow[]>();
  for (const r of sorted) {
    const k = `${answerFor(r)}\0${r.why}`;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const rows: Row[] = [];
  for (const g of groups.values()) {
    if (g.length > FOLD) rows.push({ ...g[0]!, name: g.length === skills.length ? `all ${num(g.length)}` : `${num(g.length)} others`, folded: true });
    else rows.push(...g);
  }
  rows.sort((a, b) => byRisk(a, b) || Number(!!a.folded) - Number(!!b.folded));
  const extra = rows.length - MAX_ROWS;
  const show = extra > 0 ? rows.slice(0, MAX_ROWS - 1) : rows;

  const counts = new Map<Answer, number>();
  for (const r of sorted) counts.set(answerFor(r), (counts.get(answerFor(r)) ?? 0) + 1);
  const tally = [...counts].map(([a, n]) => `${num(n)} ${a.toLowerCase()}`).join(', ');
  const at = v.commit ? ` at commit ${v.commit.slice(0, 12)}` : '';
  const unread = counts.get('NOT CHECKED') ?? 0;
  const checked = unread ? `${num(skills.length - unread)} of ${num(skills.length)}` : `${skills.length}`;

  // a long folder path keeps its last part, the skill's own name, and as much of the start as fits
  // folders every path shares tell the rows nothing, so they go first
  const paths = show.filter((r) => r.name.includes('/')).map((r) => r.name.split('/'));
  let shared = 0;
  while (paths.length > 1 && paths.every((p) => p.length - 1 > shared && p[shared] === paths[0]![shared])) shared++;
  const name = (full: string) => {
    const s = shared && full.includes('/') ? full.split('/').slice(shared).join('/') : full;
    if (s.length <= MAX_NAME) return s;
    const last = s.slice(s.lastIndexOf('/') + 1);
    const room = MAX_NAME - last.length - 4;
    return room > 4 ? `${s.slice(0, room)}.../${last}` : `${last.slice(0, MAX_NAME - 3)}...`;
  };
  const w1 = Math.max(5, ...show.map((r) => name(r.name).length));
  const w2 = Math.max(...show.map((r) => answerFor(r).length));
  const out = [`  ${checked} skills checked${at}: ${tally}.`, '', c.dim(`  ${'SKILL'.padEnd(w1)}  ${'ANSWER'.padEnd(w2)}  REASON`)];
  // pad the plain text first: color codes would throw the widths off
  // a long reason wraps inside its own column, or the terminal wraps it under the skill names
  const indent = 2 + w1 + 2 + w2 + 2;
  for (const r of show) {
    const [first, ...more] = wrap(r.why, width ? width - indent - 1 : Infinity);
    out.push(`  ${name(r.name).padEnd(w1)}  ${COLOR[answerFor(r)](answerFor(r).padEnd(w2))}  ${first}`);
    for (const l of more) out.push(`${' '.repeat(indent)}${l}`);
  }
  if (extra > 0) out.push(c.dim(`  ... and ${extra + 1} more rows (use --json for all)`));

  const fixes = sorted.filter((r) => r.canonical && !isOfficial(r.verdict)).slice(0, 10);
  if (fixes.length) {
    const w = Math.max(...fixes.map((r) => name(r.name).length));
    out.push('', `  ${c.bold('Official versions:')}`);
    for (const r of fixes) out.push(`    ${name(r.name).padEnd(w)}  ${r.canonical}`);
  }

  // problems with the repo itself (skills that weren't read, a lookup that failed) always show
  const general = v.evidence.filter((e) => e.check === 'lookup');
  if (details || general.length) out.push('');
  for (const e of details ? v.evidence : general) out.push(...evidenceLine(e, width));
  if (!details) out.push('', c.dim('  Add --details to see the file and line behind each answer.'));
  return out;
}

const num = (n: number) => n.toLocaleString('en-US');

// a summary that comes in parts is three sentences long. one row each, so the way forward isn't
// at the far end of a paragraph
function partRows(parts: NonNullable<Verdict['parts']>, width?: number): string[] {
  const rows = [['RESULT', parts.what], ['REASON', parts.why], ['NEXT STEP', parts.next]] as const;
  const w = Math.max(...rows.map(([label]) => label.length));
  const indent = 2 + w + 2;
  return rows.flatMap(([label, text]) => {
    const [first, ...more] = wrap(text, width ? width - indent - 1 : Infinity);
    return [`  ${c.dim(label.padEnd(w))}  ${first}`, ...more.map((l) => `${' '.repeat(indent)}${l}`)];
  });
}

// "    warn  text", with wrapped lines lined up under the text
const TEXT_AT = 10;
function evidenceLine(e: Evidence, width?: number): string[] {
  const [first, ...more] = wrap(e.detail, width ? width - TEXT_AT - 1 : Infinity);
  return [`    ${TAG[e.result]}  ${first}`, ...more.map((l) => `${' '.repeat(TEXT_AT)}${l}`)];
}

/** split at spaces to fit `max`. too narrow to be worth it: one line */
function wrap(text: string, max: number): string[] {
  if (text.length <= max || max < 20) return [text];
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}
