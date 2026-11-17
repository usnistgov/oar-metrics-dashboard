import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import {
  monthIndex,
  monthKeyOf,
  parseIsoMonth,
  parseMonthYear,
  rowMonth,
  rowMonthKey,
  sortByMonth,
  withMonths,
} from './month';
import { distinctYears, filterByMonthRange, filterByMonthYear, monthYearOptions } from './month-filter';
import { RepoMetric } from './models/metrics.models';

const row = (month_year: string, timestamp?: string): RepoMetric => ({
  month_year,
  ...(timestamp ? { timestamp } : {}),
  total_size: 0,
  success_download: 1,
  unique_users: 1,
});

/** Newest first, the way the API sends them. */
const API_ROWS: RepoMetric[] = [
  row('November 2026', '2026-11-30T00:00:00'),
  row('October 2026', '2026-10-31T00:00:00'),
  row('January 2026', '2026-01-31T00:00:00'),
  row('December 2025', '2025-12-31T00:00:00'),
  row('June 2018', '2018-06-30T00:00:00'),
];

describe('month', () => {
  describe('parseMonthYear', () => {
    it('reads full and short month names in any case', () => {
      expect(parseMonthYear('June 2026')).toEqual({ year: 2026, month: 6 });
      expect(parseMonthYear('Jun 2026')).toEqual({ year: 2026, month: 6 });
      expect(parseMonthYear('jun. 2026')).toEqual({ year: 2026, month: 6 });
      expect(parseMonthYear('  SEPTEMBER   2025 ')).toEqual({ year: 2025, month: 9 });
      expect(parseMonthYear('Sept 2025')).toEqual({ year: 2025, month: 9 });
      expect(parseMonthYear('January 2018')).toEqual({ year: 2018, month: 1 });
      expect(parseMonthYear('December 2018')).toEqual({ year: 2018, month: 12 });
    });

    it('rejects anything else', () => {
      for (const bad of ['', 'not a date', 'Ju 2026', 'Junes 2026', 'June', '2026', 'June 26', '2026-06', null, undefined]) {
        expect(parseMonthYear(bad)).toBeNull();
      }
    });
  });

  describe('parseIsoMonth', () => {
    it('reads the year and month from ISO dates and timestamps without parsing a Date', () => {
      expect(parseIsoMonth('2026-06-30T00:00:00')).toEqual({ year: 2026, month: 6 });
      expect(parseIsoMonth('2026-06-30T23:59:59Z')).toEqual({ year: 2026, month: 6 });
      expect(parseIsoMonth('2026-06')).toEqual({ year: 2026, month: 6 });
    });

    it('rejects non-ISO text and impossible months', () => {
      for (const bad of ['', 'June 2026', '2026-13-01', '2026-00-01', '26-06-01', null, undefined]) {
        expect(parseIsoMonth(bad)).toBeNull();
      }
    });
  });

  describe('rowMonth', () => {
    it('prefers the ISO timestamp', () => {
      expect(rowMonth(row('June 2026', '2026-06-30T00:00:00'))).toEqual({ year: 2026, month: 6 });
    });

    it('falls back to the month_year label when the timestamp is missing or unreadable', () => {
      expect(rowMonth(row('June 2026'))).toEqual({ year: 2026, month: 6 });
      expect(rowMonth(row('June 2026', 'garbage'))).toEqual({ year: 2026, month: 6 });
    });

    it('returns null when neither field can be read', () => {
      expect(rowMonth(row('not a date'))).toBeNull();
      expect(rowMonthKey(row('not a date'))).toBeNull();
    });
  });

  it('builds sortable keys and month indexes', () => {
    expect(monthKeyOf({ year: 2026, month: 6 })).toBe('2026-06');
    expect(monthKeyOf({ year: 2026, month: 11 })).toBe('2026-11');
    expect(monthIndex({ year: 2026, month: 1 }) - monthIndex({ year: 2025, month: 12 })).toBe(1);
  });

  describe('sortByMonth', () => {
    it('turns the API newest-first order into oldest-first', () => {
      expect(sortByMonth(API_ROWS).map((r) => r.month_year)).toEqual([
        'June 2018',
        'December 2025',
        'January 2026',
        'October 2026',
        'November 2026',
      ]);
    });

    it('does not change the input array', () => {
      const input = [...API_ROWS];
      sortByMonth(input);
      expect(input).toEqual(API_ROWS);
    });

    it('puts unreadable rows last without scrambling the readable ones', () => {
      const rows = [row('bad one'), row('March 2026'), row('bad two'), row('January 2026')];
      expect(sortByMonth(rows).map((r) => r.month_year)).toEqual(['January 2026', 'March 2026', 'bad one', 'bad two']);
    });

    it('sorts label-only rows (no timestamp) too', () => {
      const rows = [row('November 2026'), row('February 2026'), row('August 2025')];
      expect(sortByMonth(rows).map((r) => r.month_year)).toEqual(['August 2025', 'February 2026', 'November 2026']);
    });
  });

  it('withMonths pairs rows with their month, oldest first, dropping unreadable rows', () => {
    const out = withMonths([...API_ROWS, row('not a date')]);
    expect(out.map((x) => monthKeyOf(x.ym))).toEqual(['2018-06', '2025-12', '2026-01', '2026-10', '2026-11']);
    expect(out[0].row.month_year).toBe('June 2018');
  });

  /**
   * Firefox and Safari return "Invalid Date" for text like "June 2026"; Jest runs on Node, which
   * reads it like Chrome does. This swaps in a Date that only accepts ISO text (what every browser
   * is required to read) and checks that month handling still works.
   */
  describe('with a strict Date like Firefox and Safari', () => {
    const RealDate = Date;
    beforeAll(() => {
      const strict = new Proxy(RealDate, {
        construct(target, args: unknown[]) {
          const [value] = args;
          if (typeof value === 'string' && !/^\d{4}-\d{2}(-\d{2})?(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value.trim())) {
            return new RealDate(NaN);
          }
          return new (target as DateConstructor)(...(args as []));
        },
      });
      (globalThis as { Date: DateConstructor }).Date = strict as DateConstructor;
    });
    afterAll(() => {
      (globalThis as { Date: DateConstructor }).Date = RealDate;
    });

    it('really does reject "June 2026"', () => {
      expect(isNaN(new Date('June 2026').getTime())).toBe(true);
    });

    it('still sorts, lists and filters months, with and without timestamps', () => {
      const labelsOnly = API_ROWS.map((r) => row(r.month_year));
      for (const rows of [API_ROWS, labelsOnly]) {
        expect(sortByMonth(rows)[0].month_year).toBe('June 2018');
        expect(monthYearOptions(rows).map((o) => o.value)).toEqual(['2018-06', '2025-12', '2026-01', '2026-10', '2026-11']);
        expect(distinctYears(rows)).toEqual([2026, 2025, 2018]);
        expect(filterByMonthYear(rows, 9, 2026).map((r) => r.month_year)).toEqual(['October 2026']);
        expect(filterByMonthRange(rows, '2026-01', '2026-10').map((r) => r.month_year)).toEqual([
          'October 2026',
          'January 2026',
        ]);
      }
    });
  });

  /**
   * Guard: nothing in the app may hand a month row's text to `new Date` or `Date.parse` again.
   * Use rowMonth / sortByMonth / withMonths from month.ts instead.
   */
  it('no source file parses month_year or timestamp with Date', () => {
    const root = join(__dirname);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) files.push(path);
      }
    };
    walk(root);

    const pattern = /(new\s+Date|Date\.parse)\s*\([^)]*\b(month_year|timestamp)\b/;
    const offenders = files.filter((f) => pattern.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
    expect(files.length).toBeGreaterThan(20);
  });
});
