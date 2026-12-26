// all-time totals count as a year's worth: it overstates old packages, but keeps the thresholds usable
const WEEKS = { week: 1, month: 30 / 7, quarter: 90 / 7, total: 52 };
/** rough weekly rate, so numbers from different registries can be compared */
export const perWeek = (d) => d.count / WEEKS[d.period];
/** a weekly threshold in another period's terms */
export const inPeriod = (weekly, period) => weekly * WEEKS[period];
// below this a package is barely used, and its age starts to matter (see the brand-new rule)
export const QUIET_WEEKLY = 1000;
/** unknown counts as quiet: brand-new packages often have no download numbers yet */
export const isQuiet = (d) => !d || perWeek(d) < QUIET_WEEKLY;
export function fmtCount(n) {
    if (n >= 1e9)
        return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6)
        return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3)
        return `${(n / 1e3).toFixed(1)}k`;
    return String(Math.round(n));
}
export const fmtDownloads = (d) => (d.period === 'total' ? `${fmtCount(d.count)} all time` : `${fmtCount(d.count)}/${d.period}`);
