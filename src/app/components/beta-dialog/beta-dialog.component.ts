import { Component, DestroyRef, inject, signal } from '@angular/core';
import { Clipboard } from '@angular/cdk/clipboard';
import { MatDialogModule } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ConfigService } from '../../services/config.service';

/** How long the copy button shows its "copied" check before going back to the copy icon. */
const COPIED_MS = 2000;

/**
 * Opened from the beta pill in the header: says the dashboard is still in beta and how to report a
 * problem or send a suggestion. Shows the deployed version, which helps when someone reports an issue.
 */
@Component({
  selector: 'app-beta-dialog',
  standalone: true,
  imports: [MatDialogModule, MatIconModule, MatTooltipModule],
  templateUrl: './beta-dialog.component.html',
  styleUrl: './beta-dialog.component.css',
})
export class BetaDialogComponent {
  private clipboard = inject(Clipboard);
  readonly version = inject(ConfigService).get('version');
  readonly supportEmail = 'datasupport@nist.gov';
  readonly mailto = `mailto:${this.supportEmail}?subject=${encodeURIComponent('Metrics dashboard feedback')}`;

  /** True for a moment after the email address was copied. */
  readonly copied = signal(false);
  private copiedTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.copiedTimer));
  }

  copyEmail(): void {
    if (!this.clipboard.copy(this.supportEmail)) return;
    this.copied.set(true);
    clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => this.copied.set(false), COPIED_MS);
  }
}
