import { Component, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MetricsService } from '../../services/metrics.service';
import { WatchlistService } from '../../services/watchlist.service';
import { DataSetMetric, EnrichedDataSetMetric } from '../../models/metrics.models';
import { DatasetDetailComponent } from '../dataset-detail/dataset-detail.component';
import { AppDatePipe } from '../../app-date.pipe';

/**
 * Latest Downloads card: the five most recently downloaded datasets, with their titles resolved
 * from the shared per-record cache. If title lookups fail (for example while the metrics service is
 * rate limiting), the rows still show, with the ediid standing in and a note saying why; the titles
 * are looked up again once the service recovers.
 */
@Component({
  selector: 'app-latest-downloads',
  standalone: true,
  imports: [CommonModule, MatIconModule, MatTooltipModule, MatDialogModule, AppDatePipe],
  templateUrl: './latest-downloads.component.html',
  styleUrl: './latest-downloads.component.css'
})
export class LatestDownloadsComponent implements OnInit {
  private metrics = inject(MetricsService);
  private dialog = inject(MatDialog);
  private destroyRef = inject(DestroyRef);
  readonly watch = inject(WatchlistService);

  recentLogs: EnrichedDataSetMetric[] = []; // The 5 most recent downloads with their titles.
  loading = signal(true);
  errorMsg = signal<string | null>(null);
  /** How many of the shown rows have no title because the lookup failed. */
  missingTitles = signal(0);
  /** The note shown under the list when some titles are missing. */
  readonly titlesNote = this.metrics.titlesMissingText;

  private lastData: DataSetMetric[] = [];

  ngOnInit(): void {
    // Read the shared dataset list; re-render on auto/manual refresh.
    this.metrics.datasetMetrics$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((data) => this.render(data));
    // Missing titles: try again when the service recovers or the catalog (fallback titles) arrives.
    this.metrics.titlesRetry$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (this.missingTitles() > 0) this.render(this.lastData);
    });
  }

  // Public landing page for a dataset on the NIST PDR (the "View Dataset" hover action).
  datasetUrl(ediid: string): string {
    return `https://data.nist.gov/od/id/${ediid}`;
  }

  // Open the right-side detail drawer for a dataset row.
  openDetail(log: EnrichedDataSetMetric): void {
    this.dialog.open(DatasetDetailComponent, {
      data: { metric: log },
      panelClass: 'detail-panel',
      position: { right: '0', top: '0' },
      width: '420px',
      maxWidth: '92vw',
      height: '100vh',
      autoFocus: 'dialog',
      ariaLabel: 'Dataset details',
    });
  }

  private render(data: DataSetMetric[]): void {
    this.lastData = data;
    // A few extra (top 10) so we can still show 5 after dropping any that have no record.
    const recent = data
      .filter((item) => item.last_time_logged)
      .sort((a, b) => new Date(b.last_time_logged ?? 0).getTime() - new Date(a.last_time_logged ?? 0).getTime())
      .slice(0, 10);

    if (recent.length === 0) {
      this.recentLogs = [];
      this.missingTitles.set(0);
      this.errorMsg.set(this.metrics.datasetError() ? this.metrics.loadErrorText() : null);
      this.loading.set(false);
      return;
    }

    this.metrics
      .withTitles(recent)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(({ items }) => {
        this.recentLogs = items.slice(0, 5);
        this.missingTitles.set(this.recentLogs.filter((l) => l.title === l.ediid).length);
        this.errorMsg.set(null);
        this.loading.set(false);
      });
  }
}
