import { Injectable, computed, signal } from '@angular/core';

/** Which clock dates and times are shown in: the viewer's own time zone, or UTC. */
export type TimeZoneMode = 'local' | 'utc';

const STORAGE_KEY = 'metrics.timezone';

/**
 * The viewer's choice of time zone for every date and time on the dashboard (set in Settings,
 * remembered per browser). The default is the viewer's own time zone.
 *
 * Monthly totals are not affected: the metrics service counts each month in UTC, so a month is the
 * same month whichever zone is picked.
 */
@Injectable({ providedIn: 'root' })
export class TimeZoneService {
  readonly mode = signal<TimeZoneMode>(readMode());

  /** The zone to pass to Intl and Angular's date formatting: 'UTC', or undefined for the viewer's own. */
  readonly zone = computed(() => (this.mode() === 'utc' ? 'UTC' : undefined));

  /** Short name of the viewer's own zone right now, for the Settings label (for example "EST"). */
  readonly localName = zoneName(Date.now(), undefined);

  setMode(mode: TimeZoneMode): void {
    this.mode.set(mode);
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      /* storage unavailable: the choice lasts for this visit only */
    }
  }

  /** Short name of the chosen zone at a given moment, for example "UTC", "EST" or "EDT". */
  nameAt(ms: number): string {
    return zoneName(ms, this.zone());
  }
}

function readMode(): TimeZoneMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'utc' ? 'utc' : 'local';
  } catch {
    return 'local';
  }
}

function zoneName(ms: number, zone: string | undefined): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(ms);
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? (zone ?? '');
  } catch {
    return zone ?? '';
  }
}
