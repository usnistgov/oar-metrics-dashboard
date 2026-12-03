import { TestBed } from '@angular/core/testing';
import { BetaDialogComponent } from './beta-dialog.component';
import { ConfigService } from '../../services/config.service';

describe('BetaDialogComponent', () => {
  function render() {
    TestBed.configureTestingModule({
      imports: [BetaDialogComponent],
      providers: [{ provide: ConfigService, useValue: { get: () => '1.2.3' } }],
    });
    const f = TestBed.createComponent(BetaDialogComponent);
    f.detectChanges();
    return f.nativeElement as HTMLElement;
  }

  it('shows the deployed version', () => {
    expect(render().querySelector('.beta-version')?.textContent).toContain('Version 1.2.3');
  });

  it('does not list a contact email', () => {
    const el = render();
    expect(el.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(el.textContent).not.toContain('@');
  });
});
