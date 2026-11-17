import { Component, inject, output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MetricsService } from '../../services/metrics.service';
import { countdown } from '../../countdown';

/**
 * Shared "couldn't load / retry" state, used wherever a base-data load fails (dashboard, collections)
 * so the failure looks and reads the same everywhere. Emits `retry` for the host to re-fetch.
 *
 * When the failure came from the server rate limiting us (HTTP 429), it says so and holds the retry
 * button until the server's requested wait has passed, so people don't retry straight into the limit.
 */
@Component({
  selector: 'app-load-error',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './load-error.component.html',
  styleUrl: './load-error.component.css',
})
export class LoadErrorComponent {
  readonly retry = output<void>();

  private readonly metrics = inject(MetricsService);
  readonly busy = this.metrics.busy;
  readonly wait = countdown(() => this.metrics.retryAt());
}
