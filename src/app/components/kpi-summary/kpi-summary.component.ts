import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { NgTemplateOutlet } from '@angular/common';
import { MetricsService } from '../../services/metrics.service';
import { CatalogCoverage, DataSetMetric, RepoMetric } from '../../models/metrics.models';
import { formatApiDate, formatSize, parseApiDate } from '../../format';
import { TimeZoneService } from '../../services/time-zone.service';
import { animateCount } from '../../animate';
import { monthIndex, withMonths } from '../../month';

/**
 * Executive KPI strip across the top of the dashboard: all-time downloads and download volume (each
 * with a "this year" sub-stat and a monthly sparkline), the most recent download, datasets tracked,
 * and how far back the data goes. Reads the already-cached repo + dataset metrics (no extra API
 * calls); the big numbers count up on load.
 *
 * Each tile fills in as soon as its own data arrives: the monthly totals come first (one request),
 * the most recent download needs the dataset list, and "Datasets tracked" also needs the catalog.
 */
@Component({
  selector: 'app-kpi-summary',
  imports: [MatIconModule, MatTooltipModule, MatProgressSpinnerModule, NgTemplateOutlet],
  templateUrl: './kpi-summary.component.html',
  styleUrl: './kpi-summary.component.css',
})
export class KpiSummaryComponent {
  readonly metrics = inject(MetricsService);
  private destroyRef = inject(DestroyRef);
  private tz = inject(TimeZoneService);

  // Whether to render the KPI tiles. When false (the KPI widget is hidden in Settings), nothing
  // renders - the Settings / Refresh actions live in the app header now.
  readonly showTiles = input(true);
  // Gates the tile rise-in animation so it plays as the loading overlay clears (not behind the blur).
  readonly ready = input(false);

  // Animated big numbers.
  readonly downloads = signal(0);
  readonly volumeTb = signal(0);
  readonly datasets = signal(0);
  readonly volTargetTb = signal(0); // final volume, so the unit (TB/PB) is stable during count-up

  // Catalog coverage (how many cataloged datasets have usage) - drives the Datasets tracked bar.
  readonly coverage = toSignal(this.metrics.catalogCoverage$, {
    initialValue: { catalog: 0, withUsage: 0, untracked: 0, offCatalog: 0, coverage: 0 } as CatalogCoverage,
  });
  readonly coveragePct = computed(() => Math.round(this.coverage().coverage * 100));
  readonly catalogLabel = computed(() => this.coverage().catalog.toLocaleString());

  // "This year" sub-stats (preformatted), the most-recent download, and the date-range tiles.
  readonly downloadsYear = signal('');
  readonly volumeYear = signal('');
  readonly recentRelative = signal('-');
  /** Newest download time (epoch ms), 0 until the dataset list is in. */
  private readonly recentMs = signal(0);
  readonly recentAbsolute = computed(() => {
    const ms = this.recentMs();
    if (!ms) return '';
    const text = formatApiDate(ms, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, this.tz.zone());
    return `${text} ${this.tz.nameAt(ms)}`;
  });
  readonly since = signal('-');
  readonly span = signal('');

  // Current month (month-to-date) downloads + volume, shown together in one tile.
  readonly monthName = signal('');
  readonly monthDownloads = signal('-');
  readonly monthVolume = signal('-');

  // Sparkline geometry (SVG point strings over a 100x28 viewBox).
  readonly dlLine = signal('');
  readonly dlArea = signal('');
  readonly volLine = signal('');
  readonly volArea = signal('');

  // Formatted big-number displays.
  readonly downloadsLabel = computed(() => this.compact(this.downloads()));
  // Whether each source has delivered yet. Tiles show a spinner until theirs has, and "unavailable"
  // if it came back with nothing because the load failed.
  readonly repoLoaded = signal(false);
  readonly recentLoaded = signal(false);
  readonly datasetsLoaded = signal(false);

  readonly repoState = computed(() => tileState(this.repoLoaded(), this.metrics.repoError()));
  readonly recentState = computed(() => tileState(this.recentLoaded(), this.metrics.datasetError()));
  readonly datasetsState = computed(() => tileState(this.datasetsLoaded(), this.metrics.datasetError()));

  /** The line under a tile whose data failed to load. */
  readonly unavailableText = computed(() => (this.metrics.busy() ? 'Metrics service busy' : "Couldn't load"));

  readonly datasetsLabel = computed(() => Math.round(this.datasets()).toLocaleString());
  readonly volumeUnit = computed(() => (this.volTargetTb() >= 1000 ? 'PB' : 'TB'));
  readonly volumeLabel = computed(() =>
    this.volTargetTb() >= 1000
      ? (this.volumeTb() / 1000).toFixed(2)
      : Math.round(this.volumeTb()).toLocaleString(),
  );

  // Count up only the first time each number arrives; later refreshes set it directly.
  private animatedRepo = false;
  private animatedDatasets = false;

  constructor() {
    this.metrics.repoMetrics$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((repo) => this.computeRepo(repo));
    // The newest download is the same before and after reconciliation (merging keeps the latest
    // time), so it can use the plain list and skip waiting for the catalog.
    this.metrics.datasetMetrics$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((datasets) => this.computeRecent(datasets));
    // The count comes from the reconciled stream so "Datasets tracked" matches the coverage bar
    // (aliases collapsed to their canonical ediid, no double counting).
    this.metrics.reconciledDatasets$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((datasets) => this.computeDatasets(datasets));
  }

  private computeRepo(repo: RepoMetric[]): void {
    this.repoLoaded.set(true);
    // The API returns months newest-first; withMonths reads each row's month and sorts oldest-first.
    const months = withMonths(repo).map(({ row, ym }) => ({ m: row, ym }));

    const dl = months.map((x) => x.m.success_download ?? 0);
    const vol = months.map((x) => (x.m.total_size ?? 0) * 1e-12); // bytes -> TB

    this.dlLine.set(this.points(dl));
    this.dlArea.set(this.areaPoints(dl));
    this.volLine.set(this.points(vol));
    this.volArea.set(this.areaPoints(vol));

    const totalDownloads = dl.reduce((s, n) => s + n, 0);
    const totalVolume = vol.reduce((s, n) => s + n, 0);
    this.volTargetTb.set(totalVolume);

    if (months.length) {
      const latest = months[months.length - 1];
      const year = latest.ym.year;
      const ytd = months.filter((x) => x.ym.year === year);
      const ytdDownloads = ytd.reduce((s, x) => s + (x.m.success_download ?? 0), 0);
      const ytdVolume = ytd.reduce((s, x) => s + (x.m.total_size ?? 0) * 1e-12, 0);
      this.downloadsYear.set(`+${this.compact(ytdDownloads)} in ${year}`);
      this.volumeYear.set(`+${this.volumeText(ytdVolume)} in ${year}`);

      // Current month (the latest row) - downloads + volume, month-to-date.
      this.monthName.set(latest.m.month_year);
      this.monthDownloads.set(this.compact(latest.m.success_download ?? 0));
      this.monthVolume.set(formatSize(latest.m.total_size ?? 0));

      this.since.set(months[0].m.month_year);
      const years = (monthIndex(latest.ym) - monthIndex(months[0].ym)) / 12;
      this.span.set(
        years >= 1 ? `~${years.toFixed(1)} years of data` : `${months.length} months of data`,
      );
    }

    // Count up once on first load; later refreshes (or reduced-motion) set the value directly.
    if (this.animatedRepo || this.prefersReducedMotion()) {
      this.downloads.set(totalDownloads);
      this.volumeTb.set(totalVolume);
    } else {
      animateCount(this.downloads, totalDownloads);
      animateCount(this.volumeTb, totalVolume);
    }
    this.animatedRepo = true;
  }

  /** Most recent download = the newest last_time_logged across all datasets. */
  private computeRecent(datasets: DataSetMetric[]): void {
    this.recentLoaded.set(true);
    let recentMs = 0;
    for (const d of datasets) {
      const t = parseApiDate(d.last_time_logged);
      if (!isNaN(t) && t > recentMs) recentMs = t;
    }
    if (recentMs > 0) {
      this.recentMs.set(recentMs);
      this.recentRelative.set(this.relative(recentMs));
    }
  }

  private computeDatasets(datasets: DataSetMetric[]): void {
    if (this.animatedDatasets || this.prefersReducedMotion()) this.datasets.set(datasets.length);
    else animateCount(this.datasets, datasets.length);
    this.animatedDatasets = true;
    this.datasetsLoaded.set(true);
  }

  private prefersReducedMotion(): boolean {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  private compact(n: number): string {
    return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
  }

  /** Volume in TB, switching to PB once it reaches 1,000 TB. */
  private volumeText(tb: number): string {
    return tb >= 1000 ? `${(tb / 1000).toFixed(2)} PB` : `${Math.round(tb).toLocaleString()} TB`;
  }

  /** Compact "X ago" string for a timestamp (ms). */
  private relative(ms: number): string {
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 60) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
  }

  /** Polyline points for a sparkline over a 100x28 viewBox. */
  private points(values: number[], w = 100, h = 28): string {
    if (values.length < 2) return '';
    const max = Math.max(...values);
    const min = Math.min(...values);
    const range = max - min || 1;
    const step = w / (values.length - 1);
    return values
      .map((v, i) => `${(i * step).toFixed(1)},${(h - ((v - min) / range) * h).toFixed(1)}`)
      .join(' ');
  }

  /** Same points, closed to the baseline, for the filled area under the line. */
  private areaPoints(values: number[], w = 100, h = 28): string {
    const p = this.points(values, w, h);
    return p ? `0,${h} ${p} ${w},${h}` : '';
  }
}

/** What a KPI tile shows: a spinner while its data loads, the value, or "unavailable" on failure. */
export type TileState = 'loading' | 'ok' | 'failed';

function tileState(loaded: boolean, failed: boolean): TileState {
  if (!loaded) return 'loading';
  return failed ? 'failed' : 'ok';
}
