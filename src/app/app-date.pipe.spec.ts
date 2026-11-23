import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { TestBed } from '@angular/core/testing';
import { AppDatePipe } from './app-date.pipe';
import { TimeZoneService } from './services/time-zone.service';
import { formatApiDate } from './format';

describe('AppDatePipe', () => {
  let pipe: AppDatePipe;
  let tz: TimeZoneService;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: [AppDatePipe] });
    pipe = TestBed.inject(AppDatePipe);
    tz = TestBed.inject(TimeZoneService);
  });
  afterEach(() => localStorage.clear());

  it('reads API timestamps (no zone marker) as UTC', () => {
    tz.setMode('utc');
    expect(pipe.transform('2026-11-19T18:50:11', 'MMM d, h:mm a', true)).toBe('Nov 19, 6:50 PM UTC');
  });

  it("shows the viewer's own zone by default", () => {
    expect(tz.mode()).toBe('local');
    // Whatever zone the test runs in, it must match what the browser itself would show.
    const ms = Date.UTC(2026, 10, 19, 18, 50, 11);
    const expected = new Date(ms).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
    expect(pipe.transform('2026-11-19T18:50:11', 'h:mm a')).toBe(expected);
  });

  it('follows a change of zone straight away', () => {
    tz.setMode('utc');
    expect(pipe.transform('2026-11-19T02:00:00', 'MMM d')).toBe('Nov 19');
    tz.setMode('local');
    const local = new Date(Date.UTC(2026, 10, 19, 2)).toLocaleString('en-US', { month: 'short', day: 'numeric' });
    expect(pipe.transform('2026-11-19T02:00:00', 'MMM d')).toBe(local);
  });

  it('shows a plain calendar date as that date in every zone', () => {
    for (const mode of ['local', 'utc'] as const) {
      tz.setMode(mode);
      expect(pipe.transform('2026-06-01', 'MMM d, y')).toBe('Jun 1, 2026');
    }
  });

  it('returns null for missing or unreadable input', () => {
    expect(pipe.transform(null)).toBeNull();
    expect(pipe.transform(undefined)).toBeNull();
    expect(pipe.transform('')).toBeNull();
    expect(pipe.transform('not a date')).toBeNull();
  });

  it('accepts Dates and epoch ms', () => {
    tz.setMode('utc');
    const ms = Date.UTC(2026, 0, 2, 3, 4);
    expect(pipe.transform(ms, 'yyyy-MM-dd HH:mm')).toBe('2026-01-02 03:04');
    expect(pipe.transform(new Date(ms), 'yyyy-MM-dd HH:mm')).toBe('2026-01-02 03:04');
  });
});

describe('TimeZoneService', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('remembers the choice across visits', () => {
    TestBed.inject(TimeZoneService).setMode('utc');
    TestBed.resetTestingModule();
    const again = TestBed.inject(TimeZoneService);
    expect(again.mode()).toBe('utc');
    expect(again.zone()).toBe('UTC');
    expect(again.nameAt(Date.now())).toBe('UTC');
  });

  it('defaults to the viewer zone, with its short name for the label', () => {
    const tz = TestBed.inject(TimeZoneService);
    expect(tz.zone()).toBeUndefined();
    expect(tz.localName).toMatch(/\S/);
  });
});

describe('formatApiDate', () => {
  it('formats in the given zone and returns empty text for bad input', () => {
    expect(formatApiDate('2026-03-05T02:00:00', { month: 'short', day: 'numeric' }, 'UTC')).toBe('Mar 5');
    expect(formatApiDate('2026-03-05T02:00:00', { month: 'short', day: 'numeric' }, 'America/New_York')).toBe('Mar 4');
    expect(formatApiDate(undefined, { month: 'short' }, 'UTC')).toBe('');
  });
});

/**
 * Guard: templates must use `appDate`, not Angular's `date` pipe, which reads the API's UTC times
 * as local time and ignores the time zone setting.
 */
it('no template uses the plain date pipe', () => {
  const root = join(__dirname);
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.html') && /\|\s*date\b/.test(readFileSync(path, 'utf8'))) offenders.push(path.slice(root.length + 1));
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
});
