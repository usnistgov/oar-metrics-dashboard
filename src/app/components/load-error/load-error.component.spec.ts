import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LoadErrorComponent } from './load-error.component';
import { MetricsService } from '../../services/metrics.service';

describe('LoadErrorComponent', () => {
  const busy = signal(false);
  const retryAt = signal(0);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    busy.set(false);
    retryAt.set(0);
    TestBed.configureTestingModule({
      imports: [LoadErrorComponent],
      providers: [{ provide: MetricsService, useValue: { busy, retryAt } }],
    });
  });
  afterEach(() => jest.useRealTimers());

  function render() {
    const fixture = TestBed.createComponent(LoadErrorComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('shows the generic failure with an enabled retry button', () => {
    const { el } = render();
    expect(el.querySelector('.load-error-title')?.textContent).toContain("Couldn't load the metrics");
    const button = el.querySelector('button') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain('Try again');
  });

  it('explains a rate limit and holds the retry button until the wait is over', () => {
    busy.set(true);
    retryAt.set(Date.now() + 3000);
    const { fixture, el } = render();
    const button = el.querySelector('button') as HTMLButtonElement;

    expect(el.querySelector('.load-error-title')?.textContent).toContain('The metrics service is busy');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('Try again in 3s');

    jest.advanceTimersByTime(3000);
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    expect(button.textContent?.trim()).toMatch(/Try again$/);
  });
});
