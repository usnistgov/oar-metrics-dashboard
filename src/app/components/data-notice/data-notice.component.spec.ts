import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DataNoticeComponent } from './data-notice.component';
import { MetricsService } from '../../services/metrics.service';

describe('DataNoticeComponent', () => {
  const stub = {
    ready: signal(true),
    refreshing: signal(false),
    partial: signal(false),
    busy: signal(false),
    retryAt: signal(0),
    refresh: jest.fn(),
  };

  beforeEach(() => {
    stub.ready.set(true);
    stub.refreshing.set(false);
    stub.partial.set(false);
    stub.busy.set(false);
    stub.refresh.mockReset();
    TestBed.configureTestingModule({
      imports: [DataNoticeComponent],
      providers: [{ provide: MetricsService, useValue: stub }],
    });
  });

  function render() {
    const fixture = TestBed.createComponent(DataNoticeComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('shows nothing when all the data loaded', () => {
    const { el } = render();
    expect(el.querySelector('.data-notice')).toBeNull();
  });

  it('says the figures may be incomplete, naming a busy server when that was the cause', () => {
    stub.partial.set(true);
    stub.busy.set(true);
    const { el } = render();
    expect(el.querySelector('.data-notice-text')?.textContent).toContain('the metrics service is busy');
  });

  it('retries with a full refresh, and can be dismissed', () => {
    stub.partial.set(true);
    const { fixture, el } = render();
    (el.querySelector('.data-notice-retry') as HTMLButtonElement).click();
    expect(stub.refresh).toHaveBeenCalled();

    (el.querySelector('.data-notice-close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.data-notice')).toBeNull();
  });
});
