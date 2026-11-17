/**
 * Reading the month of a repository metrics row, the same way in every browser.
 *
 * The RMM API labels each month with text like "June 2026". `new Date("June 2026")` only works in
 * Chrome: Firefox and Safari (and every browser on iOS, which all use Safari's engine) return
 * "Invalid Date", because the JavaScript standard leaves non-ISO date text up to each browser.
 * That once made the monthly charts run backwards and the KPI tiles show zero outside Chrome.
 *
 * So month rows are never given to `new Date`. The month is taken from the first seven characters
 * of the row's ISO `timestamp` ("2026-06-30T00:00:00" gives 2026-06), which is plain text slicing
 * with no time zone involved. If the timestamp is missing, the `month_year` label is read against
 * a table of English month names instead.
 */

/** A calendar month: `month` is 1 for January through 12 for December. */
export interface YearMonth {
  year: number;
  month: number;
}

/** The fields of a month row that carry its month. */
export interface MonthRow {
  month_year?: string;
  timestamp?: string;
}

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/**
 * Reads "June 2026", "Jun 2026" or "jun. 2026" (any case) as a month. Names must be the full name
 * or at least its first three letters. Returns null for anything else.
 */
export function parseMonthYear(text: string | null | undefined): YearMonth | null {
  const match = /^([A-Za-z]{3,})\.?\s+(\d{4})$/.exec((text ?? '').trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const index = MONTH_NAMES.findIndex((full) => full.startsWith(name));
  return index < 0 ? null : { year: Number(match[2]), month: index + 1 };
}

/** Reads the "YYYY-MM" start of an ISO date or timestamp, or null. */
export function parseIsoMonth(text: string | null | undefined): YearMonth | null {
  const match = /^(\d{4})-(\d{2})/.exec((text ?? '').trim());
  if (!match) return null;
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? { year: Number(match[1]), month } : null;
}

/** The month a row belongs to: from its ISO timestamp, else from its "June 2026" label. */
export function rowMonth(row: MonthRow): YearMonth | null {
  return parseIsoMonth(row.timestamp) ?? parseMonthYear(row.month_year);
}

/** "2026-06": sorts correctly as plain text. */
export function monthKeyOf(ym: YearMonth): string {
  return `${ym.year}-${String(ym.month).padStart(2, '0')}`;
}

/** The row's "2026-06" key, or null if its month can't be read. */
export function rowMonthKey(row: MonthRow): string | null {
  const ym = rowMonth(row);
  return ym ? monthKeyOf(ym) : null;
}

/** Months counted from year 0, so the difference of two is the number of months between them. */
export function monthIndex(ym: YearMonth): number {
  return ym.year * 12 + (ym.month - 1);
}

/** Rows paired with their month, oldest first. Rows whose month can't be read are left out. */
export function withMonths<T extends MonthRow>(rows: readonly T[]): { row: T; ym: YearMonth }[] {
  return rows
    .map((row) => ({ row, ym: rowMonth(row) }))
    .filter((x): x is { row: T; ym: YearMonth } => x.ym !== null)
    .sort((a, b) => monthIndex(a.ym) - monthIndex(b.ym));
}

/**
 * A copy of the rows in month order, oldest first (the API sends newest first). Rows whose month
 * can't be read keep their relative order and go last, so one bad row never scrambles the rest.
 */
export function sortByMonth<T extends MonthRow>(rows: readonly T[]): T[] {
  const keyed = rows.map((row) => ({ row, key: rowMonthKey(row) }));
  return keyed
    .sort((a, b) => (a.key === null ? (b.key === null ? 0 : 1) : b.key === null ? -1 : a.key.localeCompare(b.key)))
    .map((x) => x.row);
}
