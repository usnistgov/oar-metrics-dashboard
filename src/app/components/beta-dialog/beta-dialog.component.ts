import { Component, inject } from '@angular/core';
import { MatDialogModule } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { ConfigService } from '../../services/config.service';

/**
 * Opened from the beta pill in the header: says the dashboard is still in beta and shows the
 * deployed version.
 */
@Component({
  selector: 'app-beta-dialog',
  standalone: true,
  imports: [MatDialogModule, MatIconModule],
  templateUrl: './beta-dialog.component.html',
  styleUrl: './beta-dialog.component.css',
})
export class BetaDialogComponent {
  readonly version = inject(ConfigService).get('version');
}
