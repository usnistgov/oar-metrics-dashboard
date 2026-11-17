import { RepoMetric } from './models/metrics.models';
import { monthKeyOf, rowMonth, rowMonthKey } from './month';

/** Dropdown value: a 0-based month index, a 4-digit year, or 'all' (no constraint). */
export type MonthValue = number | 'all';
export type YearValue = number | 'all';

/** Month options for the filter dropdown (value is the JS month index). */
export const MONTHS: { value: number; label: string }[] = [
  { value: 0, label: 'January' },
  { value: 1, label: 'February' },
  { value: 2, label: 'March' },
  { value: 3, label: 'April' },
  { value: 4, label: 'May' },
  { value: 5, label: 'June' },
  { value: 6, label: 'July' },
  { value: 7, label: 'August' },
  { value: 8, label: 'September' },
  { value: 9, label: 'October' },
  { value: 10, label: 'November' },
  { value: 11, label: 'December' },
];

/** Distinct years present in the data, newest first (drives the Year dropdown). */
export function distinctYears(data: RepoMetric[]): number[] {
  const set = new Set<number>();
  for (const item of data) {
    const ym = rowMonth(item);
    if (ym) set.add(ym.year);
  }
  return [...set].sort((a, b) => b - a);
}

/** Keep rows matching the selected month and/or year (either may be 'all'). */
export function filterByMonthYear(
  data: RepoMetric[],
  month: MonthValue,
  year: YearValue,
): RepoMetric[] {
  if (month === 'all' && year === 'all') return data;
  return data.filter((item) => {
    const ym = rowMonth(item);
    if (!ym) return false;
    // MonthValue is a 0-based month index; YearMonth.month is 1-based.
    return (year === 'all' || ym.year === year) && (month === 'all' || ym.month - 1 === month);
  });
}

// --- Custom month-year range (From -> To) ------------------------------------

/** A selectable month-year for the From/To range pickers. `value` is a sortable 'YYYY-MM' key. */
export interface MonthOption {
  value: string; // 'YYYY-MM'
  label: string; // 'Mon YYYY'
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Distinct month-years present in the data, oldest first - drives the From/To pickers. */
export function monthYearOptions(data: RepoMetric[]): MonthOption[] {
  const map = new Map<string, string>();
  for (const item of data) {
    const ym = rowMonth(item);
    if (!ym) continue;
    const value = monthKeyOf(ym);
    map.set(value, `${MONTH_ABBR[ym.month - 1]} ${ym.year}`);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([value, label]) => ({ value, label }));
}

/** Keep rows within the inclusive [from, to] month range (either bound may be null = open-ended). */
export function filterByMonthRange(
  data: RepoMetric[],
  from: string | null,
  to: string | null,
): RepoMetric[] {
  if (!from && !to) return data;
  return data.filter((item) => {
    const k = rowMonthKey(item);
    if (!k) return false;
    if (from && k < from) return false;
    if (to && k > to) return false;
    return true;
  });
}

/** Preset window keys shared with the range toggle (last 12 / 24 months / all). */
export type RangePreset = 'l12' | 'l24' | 'all';

/** The [from, to] month keys for a preset window over the given options (oldest-first). */
export function presetRange(options: MonthOption[], key: RangePreset): { from: string; to: string } {
  if (!options.length) return { from: '', to: '' };
  const to = options[options.length - 1].value;
  if (key === 'all') return { from: options[0].value, to };
  const n = key === 'l12' ? 12 : 24;
  return { from: options[Math.max(0, options.length - n)].value, to };
}

/** Which preset the current from/to matches (for highlighting the toggle), or '' when custom. */
export function matchPreset(options: MonthOption[], from: string, to: string): RangePreset | '' {
  if (!options.length || to !== options[options.length - 1].value) return '';
  if (from === presetRange(options, 'all').from) return 'all';
  if (from === presetRange(options, 'l12').from) return 'l12';
  if (from === presetRange(options, 'l24').from) return 'l24';
  return '';
}
