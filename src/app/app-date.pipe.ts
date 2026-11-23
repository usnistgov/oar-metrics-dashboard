import { formatDate } from '@angular/common';
import { LOCALE_ID, Pipe, PipeTransform, inject } from '@angular/core';
import { TimeZoneService } from './services/time-zone.service';
import { apiDateMs, isDateOnly } from './format';

/**
 * Formats a date from the metrics API in the time zone picked in Settings. Use it instead of
 * Angular's `date` pipe for any date on the dashboard: the API sends UTC timestamps without a zone
 * marker, which the `date` pipe would read as the viewer's local time.
 *
 *   {{ log.last_time_logged | appDate: 'medium' }}         Nov 19, 2026, 1:50:11 PM
 *   {{ updated | appDate: 'shortTime' : true }}            1:50 PM EST
 *
 * Takes Angular date formats. Not pure, so it follows a change of time zone straight away; the
 * last result is reused while nothing has changed.
 */
@Pipe({ name: 'appDate', standalone: true, pure: false })
export class AppDatePipe implements PipeTransform {
  private readonly tz = inject(TimeZoneService);
  private readonly locale = inject(LOCALE_ID);
  private lastKey = '';
  private lastText: string | null = null;

  transform(value: string | number | Date | null | undefined, format = 'medium', withZone = false): string | null {
    const ms = apiDateMs(value);
    if (isNaN(ms)) return null;
    const zone = isDateOnly(value) ? 'UTC' : this.tz.zone();
    const key = `${ms}|${format}|${withZone}|${zone}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      const text = formatDate(ms, format, this.locale, zone);
      this.lastText = withZone ? `${text} ${this.tz.nameAt(ms)}` : text;
    }
    return this.lastText;
  }
}
