import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { LatestDownloadsComponent } from './latest-downloads.component';
import { RmmGateService } from '../../services/rmm-gate.service';
import { TITLES_BUSY_MESSAGE } from '../../services/metrics.service';

describe('LatestDownloadsComponent', () => {
  let component: LatestDownloadsComponent;
  let fixture: ComponentFixture<LatestDownloadsComponent>;
  let http: HttpTestingController;

  const isList = (r: { url: string }) => r.url.includes('usagemetrics/records');
  const isRecord = (id: string) => (r: { url: string }) => !isList(r) && r.url.endsWith(`/${id}`);
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [LatestDownloadsComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(LatestDownloadsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });
  afterEach(() => localStorage.clear());

  /** Two recent downloads in the dataset list. */
  function flushList(): void {
    http.expectOne(isList).flush({
      DataSetMetricsCount: 2,
      DataSetMetrics: [
        { ediid: 'ark:/88434/mds2-a', record_download: 1, last_time_logged: '2026-11-19T18:00:00' },
        { ediid: 'ark:/88434/mds2-b', record_download: 1, last_time_logged: '2026-11-19T17:00:00' },
      ],
    });
  }

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('keeps the rows and explains, instead of "no downloads", when title lookups are rate limited', () => {
    const gate = TestBed.inject(RmmGateService);
    gate.noteLimited(new HttpErrorResponse({ status: 429 }), 1); // the service is busy
    flushList();
    for (const id of ['mds2-a', 'mds2-b']) {
      http.expectOne(isRecord(id)).flush('slow down', { status: 429, statusText: 'Too Many Requests' });
    }
    fixture.detectChanges();

    expect(component.recentLogs.map((l) => l.title)).toEqual(['ark:/88434/mds2-a', 'ark:/88434/mds2-b']);
    expect(text()).not.toContain('No downloads');
    expect(text()).toContain(TITLES_BUSY_MESSAGE);

    // The service recovers: the titles are looked up again and the note goes away.
    gate.limited.set(false);
    TestBed.tick();
    http.expectOne(isRecord('mds2-a')).flush({ ResultData: [{ ediid: 'ark:/88434/mds2-a', title: 'Alpha' }] });
    http.expectOne(isRecord('mds2-b')).flush({ ResultData: [{ ediid: 'ark:/88434/mds2-b', title: 'Beta' }] });
    fixture.detectChanges();

    expect(component.recentLogs.map((l) => l.title)).toEqual(['Alpha', 'Beta']);
    expect(component.missingTitles()).toBe(0);
    expect(text()).not.toContain(TITLES_BUSY_MESSAGE);
  });

  it('still drops datasets that have no record at all', () => {
    flushList();
    http.expectOne(isRecord('mds2-a')).flush({ ResultData: [{ ediid: 'ark:/88434/mds2-a', title: 'Alpha' }] });
    http.expectOne(isRecord('mds2-b')).flush({ ResultData: [] });
    fixture.detectChanges();
    expect(component.recentLogs.map((l) => l.title)).toEqual(['Alpha']);
    expect(component.missingTitles()).toBe(0);
  });

  it('says so plainly when there are no downloads at all', () => {
    // Datasets exist, but none has a download time yet.
    http.expectOne(isList).flush({ DataSetMetricsCount: 1, DataSetMetrics: [{ ediid: 'ark:/88434/mds2-a', record_download: 0 }] });
    fixture.detectChanges();
    expect(text()).toContain('No downloads have been recorded yet.');
  });
});
