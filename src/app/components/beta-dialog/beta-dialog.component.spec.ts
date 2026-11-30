import { TestBed } from '@angular/core/testing';
import { BetaDialogComponent } from './beta-dialog.component';
import { Clipboard } from '@angular/cdk/clipboard';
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

  it('links to the support email with a feedback subject', () => {
    const link = render().querySelector('a.beta-email') as HTMLAnchorElement;
    expect(link.textContent).toContain('datasupport@nist.gov');
    expect(link.getAttribute('href')).toBe('mailto:datasupport@nist.gov?subject=Metrics%20dashboard%20feedback');
  });

  it('copies the email address and briefly shows a check', () => {
    jest.useFakeTimers();
    const copy = jest.fn(() => true);
    TestBed.overrideProvider(Clipboard, { useValue: { copy } });
    const f = TestBed.configureTestingModule({
      imports: [BetaDialogComponent],
      providers: [{ provide: ConfigService, useValue: { get: () => '1.2.3' } }],
    }).createComponent(BetaDialogComponent);
    f.detectChanges();

    (f.nativeElement.querySelector('.beta-copy') as HTMLButtonElement).click();
    f.detectChanges();
    expect(copy).toHaveBeenCalledWith('datasupport@nist.gov');
    expect(f.nativeElement.querySelector('.beta-copy mat-icon').textContent).toBe('check');

    jest.advanceTimersByTime(2000);
    f.detectChanges();
    expect(f.nativeElement.querySelector('.beta-copy mat-icon').textContent).toBe('content_copy');
    jest.useRealTimers();
  });

  it('shows the deployed version', () => {
    expect(render().querySelector('.beta-version')?.textContent).toContain('Version 1.2.3');
  });
});
