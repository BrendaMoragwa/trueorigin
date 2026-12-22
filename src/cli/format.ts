import { displayPurl } from '../core/purl.js';
import type { CheckResult, Verdict, VerdictLevel } from '../core/types.js';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = { red: paint(31), green: paint(32), yellow: paint(33), dim: paint(2), bold: paint(1) };

// most people only want "is this the real one?", so the default answer is one of four.
// the six detailed levels stay in --details and --json.
const ANSWER: Record<VerdictLevel, [string, (s: string) => string]> = {
  VERIFIED_OFFICIAL: ['OFFICIAL', c.green],
  LIKELY_OFFICIAL: ['OFFICIAL', c.green],
  UNKNOWN: ["CAN'T CONFIRM", c.yellow],
  SUSPICIOUS: ['NOT OFFICIAL', c.red],
  IMPERSONATION: ['NOT OFFICIAL', c.red],
  NOT_FOUND: ["DOESN'T EXIST", c.red],
};

// plain ascii words, not symbols: they line up, survive any terminal font, CI log or agent,
// and still read fine with NO_COLOR
const TAG: Record<CheckResult, string> = {
  pass: c.green('ok  '),
  fail: c.red('fail'),
  warn: c.yellow('warn'),
  info: c.dim('info'),
};

export function label(v: VerdictLevel): string {
  const [text, color] = ANSWER[v];
  return color(c.bold(text));
}

export interface FormatOptions {
  /** the evidence lines. on by default: they're why people can trust the answer */
  evidence?: boolean;
  /** the detailed level, e.g. "(likely official, moderate)" */
  level?: boolean;
  /** where it came from, e.g. the manifest file in a scan */
  from?: string;
}

export function formatVerdict(v: Verdict, { evidence = true, level = false, from }: FormatOptions = {}): string {
  const lvl = level ? c.dim(`  (${v.verdict.toLowerCase().replace('_', ' ')}, ${v.strength})`) : '';
  const src = from ? c.dim(`  in ${from}`) : '';
  const lines = [`${label(v.verdict)}  ${c.bold(displayPurl(v.subject))}${src}${lvl}`, `  ${v.summary}`];
  if (v.canonical) lines.push(`  ${c.bold('Official source:')} ${displayPurl(v.canonical)}`);
  if (evidence) for (const e of v.evidence) lines.push(`    ${TAG[e.result]}  ${e.detail}`);
  return lines.join('\n');
}
