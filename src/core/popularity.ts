import type { Downloads } from './types.js';

// all-time totals count as a year's worth: it overstates old packages, but keeps the thresholds usable
const WEEKS: Record<Downloads['period'], number> = { week: 1, month: 30 / 7, quarter: 90 / 7, total: 52 };

/** rough weekly rate, so numbers from different registries can be compared */
export const perWeek = (d: Downloads): number => d.count / WEEKS[d.period];
/** a weekly threshold in another period's terms */
export const inPeriod = (weekly: number, period: Downloads['period']): number => weekly * WEEKS[period];

// below this a package is barely used, and its age starts to matter (see the brand-new rule)
export const QUIET_WEEKLY = 1000;
/** unknown counts as quiet: brand-new packages often have no download numbers yet */
export const isQuiet = (d: Downloads | undefined): boolean => !d || perWeek(d) < QUIET_WEEKLY;

export function fmtCount(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

export const fmtDownloads = (d: Downloads): string => (d.period === 'total' ? `${fmtCount(d.count)} all time` : `${fmtCount(d.count)}/${d.period}`);
