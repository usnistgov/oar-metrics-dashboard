import { Component, effect, inject, signal } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MetricsService } from '../../services/metrics.service';
import { countdown } from '../../countdown';

/**
 * A slim notice under the header when the dashboard loaded only part of its data: one source failed
 * or a list is missing pages, most often because the server rate-limited us (HTTP 429). It says the
 * figures may be incomplete and offers a retry once the server's requested wait has passed. It hides
 * itself when everything is complete again and can be dismissed until then.
 */
@Component({
  selector: 'app-data-notice',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './data-notice.component.html',
  styleUrl: './data-notice.component.css',
})
export class DataNoticeComponent {
  readonly metrics = inject(MetricsService);
  readonly dismissed = signal(false);
  readonly wait = countdown(() => this.metrics.retryAt());

  constructor() {
    // A fresh problem after things recovered should show again even if an earlier one was dismissed.
    effect(() => {
      if (!this.metrics.partial()) this.dismissed.set(false);
    });
  }

  retry(): void {
    this.dismissed.set(false);
    this.metrics.refresh();
  }
}
