import { Component, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { timer } from 'rxjs';
import { RouterLink } from '@angular/router';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatMenuModule } from '@angular/material/menu';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MetricsService } from '../../services/metrics.service';
import { ConfigService } from '../../services/config.service';
import { NavDockComponent } from '../nav-dock/nav-dock.component';
import { SettingsDialogComponent } from '../settings-dialog/settings-dialog.component';
import { BetaDialogComponent } from '../beta-dialog/beta-dialog.component';
import { AppDatePipe } from '../../app-date.pipe';
import { TimeZoneService } from '../../services/time-zone.service';
import { formatApiDate } from '../../format';

/**
 * Shared app header: co-brand lockup (official NIST logo + dashboard name), primary nav (All Metrics
 * / Collections), the last-updated indicator, and the action buttons (Guide, Settings, Refresh).
 * Rendered in the app shell so it paints instantly and stays interactive during data load.
 */
@Component({
  selector: 'app-header',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    MatToolbarModule,
    MatIconModule,
    MatTooltipModule,
    MatMenuModule,
    MatDialogModule,
    NavDockComponent,
    AppDatePipe,
  ],
  templateUrl: './header.component.html',
  styleUrl: './header.component.css',
})
export class HeaderComponent {
  readonly metrics = inject(MetricsService);
  private dialog = inject(MatDialog);

  // Deployment version (runtime config), shown beside the beta badge.
  readonly version = inject(ConfigService).get('version');

  // Ticks every 30s so the relative "(X ago)" label stays current.
  private readonly tick = toSignal(timer(0, 30_000), { initialValue: 0 });

  // The header lives in the app shell on every route, so subscribing to the shared base-data stream
  // here kicks off (and keeps alive) the metrics load even on pages that don't otherwise consume it
  // - e.g. the guide. Without this, `lastUpdated` stays null on those routes and the "Updated ..."
  // chip never appears. shareReplay(refCount:false) means this shares the dashboard's fetch, not a
  // second request. The emitted value is unused; we subscribe only for the side effect.
  private readonly baseLoad = toSignal(this.metrics.repoMetrics$, { initialValue: [] });

  private readonly tz = inject(TimeZoneService);

  /** Just the time when the data is from today (in the chosen zone), otherwise the date as well. */
  readonly updatedFormat = computed(() => {
    this.tick();
    const updated = this.metrics.lastUpdated();
    const day = (d: Date) => formatApiDate(d, { year: 'numeric', month: '2-digit', day: '2-digit' }, this.tz.zone());
    return updated && day(updated) === day(new Date()) ? 'shortTime' : 'MMM d, h:mm a';
  });

  readonly relativeUpdated = computed(() => {
    this.tick();
    const updated = this.metrics.lastUpdated();
    return updated ? this.formatRelative(updated) : '';
  });

  /**
   * A menu opened by mouse click leaves focus on its trigger, which then sits inside the CDK
   * overlay's aria-hidden background (Chrome warns: focus hidden from assistive tech). Blur the
   * trigger only when it still holds focus (the mouse case); keyboard-opened menus already move
   * focus into the panel, and Material restores focus to the trigger on close regardless.
   */
  blurIfFocused(el: HTMLElement): void {
    if (document.activeElement === el) el.blur();
  }

  /** Open the settings dialog (dark mode, accent color, widget visibility). */
  openSettings(): void {
    this.dialog.open(SettingsDialogComponent, {
      width: '420px',
      maxWidth: '94vw',
      maxHeight: '85vh',
      autoFocus: 'dialog',
      ariaLabel: 'Settings',
    });
  }

  /** Open the beta dialog (what beta means here, and how to report a problem). */
  openBeta(): void {
    this.dialog.open(BetaDialogComponent, {
      width: '440px',
      maxWidth: '94vw',
      autoFocus: 'dialog',
      ariaLabelledBy: 'beta-title',
    });
  }

  private formatRelative(date: Date): string {
    const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
    if (seconds < 60) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
  }
}
