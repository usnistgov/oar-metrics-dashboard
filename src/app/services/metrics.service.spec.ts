import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, HttpHeaders, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { BUSY_MESSAGE, FAILED_MESSAGE, MetricsService } from './metrics.service';
import { RmmGateService } from './rmm-gate.service';

/** Verifies the cross-reload persistence (base lists and records in localStorage). */
describe('MetricsService persistence', () => {
  const LIST_KEY = 'metrics.datasets.v1';
  const RECORDS_KEY = 'metrics.records.v1';

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  // A single-page dataset response (count <= page size => only one page is fetched).
  function flushDatasetList(http: HttpTestingController) {
    const req = http.expectOne((r) => r.url.includes('usagemetrics/records'));
    req.flush({
      DataSetMetricsCount: 2,
      DataSetMetrics: [
        { ediid: 'ark:/88434/mds2-a', record_download: 10, last_time_logged: '2026-01-01T00:00:00' },
        { ediid: 'ark:/88434/mds2-b', record_download: 5, last_time_logged: '2026-01-02T00:00:00' },
      ],
    });
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('writes the dataset list to localStorage on first load', () => {
    const http = configure();
    TestBed.inject(MetricsService).datasetMetrics$.subscribe();
    flushDatasetList(http);
    expect(localStorage.getItem(LIST_KEY)).toBeTruthy();
    http.verify();
  });

  it('serves the dataset list from localStorage on reload (no HTTP)', () => {
    // First load → fetch + persist.
    const http1 = configure();
    TestBed.inject(MetricsService).datasetMetrics$.subscribe();
    flushDatasetList(http1);
    http1.verify();

    // Simulate a browser reload: brand-new injector + service instance.
    TestBed.resetTestingModule();
    const http2 = configure();
    let emitted: unknown[] | undefined;
    TestBed.inject(MetricsService).datasetMetrics$.subscribe((d) => (emitted = d));

    http2.expectNone((r) => r.url.includes('usagemetrics/records')); // served from cache
    expect(emitted?.length).toBe(2);
  });

  it('persists a fetched record to localStorage and reuses it on reload (no HTTP)', (done) => {
    const http1 = configure();
    const svc1 = TestBed.inject(MetricsService);
    svc1.record('ark:/a').subscribe();
    http1.expectOne((r) => r.url.includes('records/ark:/a')).flush({
      ResultData: [{ title: 'Hello', doi: 'doi:10.1/x' }],
    });

    // The write is debounced (~800ms); wait it out, then "reload".
    setTimeout(() => {
      expect(localStorage.getItem(RECORDS_KEY)).toBeTruthy();
      http1.verify();

      TestBed.resetTestingModule();
      const http2 = configure();
      const svc2 = TestBed.inject(MetricsService);
      let rec: { title?: string } | null = null;
      svc2.record('ark:/a').subscribe((r) => (rec = r));
      http2.expectNone((r) => r.url.includes('records/ark:/a')); // reused from localStorage
      expect(rec).toEqual(expect.objectContaining({ title: 'Hello' }));
      done();
    }, 1000);
  });
});

/** Verifies the catalog search request, field mapping, and error fallback. */
describe('MetricsService searchRecords', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('issues a GET to records?searchphrase= with the phrase URL-encoded', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    svc.searchRecords('foo bar/baz').subscribe();

    const req = http.expectOne(
      (r) => r.url.includes('records?searchphrase=') && r.url.includes('foo%20bar%2Fbaz'),
    );
    expect(req.request.method).toBe('GET');
    req.flush({ ResultData: [] });
    http.verify();
  });

  it('maps each result to { ediid, title, doi, domains } and drops rows without an ediid', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let results: any[] | undefined;
    svc.searchRecords('x').subscribe((r) => (results = r));

    http.expectOne((r) => r.url.includes('records?searchphrase=')).flush({
      ResultData: [
        // Has ediid, doi: prefix stripped, domains from topic tags (trimmed + de-duplicated).
        {
          ediid: 'ark:/1',
          title: 'First',
          doi: 'doi:10.1/a',
          topic: [{ tag: 'Chemistry' }, { tag: ' Chemistry ' }, { tag: 'Physics' }],
          theme: ['ShouldBeIgnored'],
        },
        // No ediid -> dropped.
        { title: 'Orphan', topic: [{ tag: 'Biology' }] },
        // No topic tags -> domains fall back to theme[]; title falls back to ediid when missing.
        { ediid: 'ark:/2', theme: ['Math', ' Math ', 'Stats'] },
      ],
    });

    expect(results?.length).toBe(2);
    expect(results?.[0]).toEqual({
      ediid: 'ark:/1',
      title: 'First',
      doi: '10.1/a',
      domains: ['Chemistry', 'Physics'],
    });
    expect(results?.[1]).toEqual({
      ediid: 'ark:/2',
      title: 'ark:/2',
      doi: undefined,
      domains: ['Math', 'Stats'],
    });
    http.verify();
  });

  it('returns an empty array on HTTP error', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let results: any[] | undefined;
    svc.searchRecords('x').subscribe((r) => (results = r));

    http
      .expectOne((r) => r.url.includes('records?searchphrase='))
      .flush('boom', { status: 500, statusText: 'Server Error' });

    expect(results).toEqual([]);
    http.verify();
  });
});

/** Verifies the dataset list collapses duplicate ediids, keeping the higher-download row. */
describe('MetricsService dedupe', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('collapses duplicate ediids to the higher-download row and keeps distinct rows', () => {
    const http = configure();
    let emitted: any[] | undefined;

    TestBed.inject(MetricsService).datasetMetrics$.subscribe((d) => (emitted = d));

    // dedupeByEdiid runs only on the multi-page path, so make the total span two pages
    // (count 101 > page size 100). Page 1 holds the duplicate + distinct row; page 2 holds
    // the higher-download duplicate of the same ediid.
    const page1 = http.expectOne((r) => r.url.includes('usagemetrics/records') && r.params.get('page') === '1');
    page1.flush({
      DataSetMetricsCount: 101,
      DataSetMetrics: [
        { ediid: 'ark:/88434/dup', record_download: 3, last_time_logged: '2026-01-01T00:00:00' },
        { ediid: 'ark:/88434/solo', record_download: 1, last_time_logged: '2026-01-03T00:00:00' },
      ],
    });

    const page2 = http.expectOne((r) => r.url.includes('usagemetrics/records') && r.params.get('page') === '2');
    page2.flush({
      DataSetMetricsCount: 101,
      DataSetMetrics: [
        { ediid: 'ark:/88434/dup', record_download: 9, last_time_logged: '2026-01-02T00:00:00' },
      ],
    });

    expect(emitted?.length).toBe(2);
    const dup = emitted?.find((r) => r.ediid === 'ark:/88434/dup');
    const solo = emitted?.find((r) => r.ediid === 'ark:/88434/solo');
    expect(dup?.record_download).toBe(9);
    expect(solo?.record_download).toBe(1);
    http.verify();
  });
});

/** Verifies the monthly repo-metrics stream: fetch + cache write, passive cache reuse, error fallback. */
describe('MetricsService repoMetrics$', () => {
  const REPO_KEY = 'metrics.repo.v1';

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('fetches repo metrics, clears the error flag, stamps lastUpdated, and saves to localStorage', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let emitted: unknown[] | undefined;
    svc.repoMetrics$.subscribe((d) => (emitted = d));

    http.expectOne((r) => r.url.includes('usagemetrics/repo')).flush({
      RepoMetrics: [{ month_year: 'January 2025', total_size: 10, success_download: 2, unique_users: 1 }],
    });

    expect(emitted?.length).toBe(1);
    expect(svc.repoError()).toBe(false);
    expect(svc.lastUpdated()).not.toBeNull();
    expect(localStorage.getItem(REPO_KEY)).toBeTruthy();
    http.verify();
  });

  it('serves repo metrics from a fresh saved copy without an HTTP call', () => {
    localStorage.setItem(
      REPO_KEY,
      JSON.stringify({
        v: 2,
        savedAt: Date.now(),
        data: [{ month_year: 'June 2025', total_size: 0, success_download: 1, unique_users: 1 }],
      }),
    );

    const http = configure();
    let emitted: unknown[] | undefined;
    TestBed.inject(MetricsService).repoMetrics$.subscribe((d) => (emitted = d));

    http.expectNone((r) => r.url.includes('usagemetrics/repo'));
    expect(emitted?.length).toBe(1);
  });

  it('sets repoError and emits [] on HTTP error', () => {
    jest.useFakeTimers();
    try {
      const http = configure();
      const svc = TestBed.inject(MetricsService);

      let emitted: unknown[] | undefined;
      svc.repoMetrics$.subscribe((d) => (emitted = d));

      // A server error is retried twice (after 1s, then 2s) before giving up; fail every attempt.
      for (let attempt = 0; attempt < 3; attempt++) {
        http
          .expectOne((r) => r.url.includes('usagemetrics/repo'))
          .flush('boom', { status: 500, statusText: 'Server Error' });
        jest.advanceTimersByTime(2000);
      }

      expect(svc.repoError()).toBe(true);
      expect(emitted).toEqual([]);
      http.verify();
    } finally {
      jest.useRealTimers();
    }
  });
});

/** Verifies a hard refresh drops the caches, shows the loader, refetches, and clears the spinner. */
describe('MetricsService refresh (hard)', () => {
  const LIST_KEY = 'metrics.datasets.v1';

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('drops the list cache synchronously, resets ready/refreshing, and refetches', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.datasetMetrics$.subscribe();

    http.expectOne((r) => r.url.includes('usagemetrics/records')).flush({
      DataSetMetricsCount: 1,
      DataSetMetrics: [{ ediid: 'ark:/88434/mds2-a', record_download: 1 }],
    });
    expect(localStorage.getItem(LIST_KEY)).toBeTruthy();

    svc.refresh();
    expect(svc.refreshing()).toBe(true);
    expect(svc.ready()).toBe(false);
    expect(localStorage.getItem(LIST_KEY)).toBeNull(); // cache dropped up front

    // The hard refresh re-pulls the list; completion clears the spinner and rewrites the cache.
    http.expectOne((r) => r.url.includes('usagemetrics/records')).flush({
      DataSetMetricsCount: 1,
      DataSetMetrics: [{ ediid: 'ark:/88434/mds2-a', record_download: 2 }],
    });
    expect(svc.refreshing()).toBe(false);
    expect(localStorage.getItem(LIST_KEY)).toBeTruthy();
    http.verify();
  });
});

/** Verifies record() degrades to null on error, and the collection rollup/detail joins. */
describe('MetricsService records and collections', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('record() emits null when the metadata fetch fails', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let rec: unknown = 'unset';
    svc.record('ark:/x').subscribe((r) => (rec = r));

    http
      .expectOne((r) => r.url.includes('records/ark:/x'))
      .flush('boom', { status: 500, statusText: 'Server Error' });

    expect(rec).toBeNull();
    http.verify();
  });

  it('discovers collections, joins members against the dataset list, and rolls up usage', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let cols: any[] | undefined;
    svc.collectionMetrics$.subscribe((c) => (cols = c));

    // Dataset list (the join source).
    http.expectOne((r) => r.url.includes('usagemetrics/records')).flush({
      DataSetMetricsCount: 2,
      DataSetMetrics: [
        { ediid: 'ark:/88434/a', record_download: 100, total_size_download: 1000, number_users: 10 },
        { ediid: 'ark:/88434/b', record_download: 50, total_size_download: 500, number_users: 5 },
      ],
    });
    // Collection discovery by @type.
    http
      .expectOne((r) => r.url.includes('rmm/records') && r.url.includes('type='))
      .flush({ ResultData: [{ '@id': 'col1', title: 'One Collection', ediid: 'ediidcol1' }] });
    // Members of col1.
    http
      .expectOne((r) => r.url.includes('isPartOf'))
      .flush({ ResultData: [{ ediid: 'ark:/88434/a' }, { ediid: 'ark:/88434/b' }] });

    expect(cols?.length).toBe(1);
    expect(cols?.[0]).toEqual(
      expect.objectContaining({
        id: 'col1',
        title: 'One Collection', // normalized: trailing "Collection" is not doubled
        memberCount: 2,
        membersWithUsage: 2,
        downloads: 150,
        size: 1500,
        users: 15,
      }),
    );
    http.verify();
  });

  it('collectionDetail() emits null for an unknown collection id', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let detail: unknown = 'unset';
    svc.collectionDetail('nope').subscribe((d) => (detail = d));

    http
      .expectOne((r) => r.url.includes('usagemetrics/records'))
      .flush({ DataSetMetricsCount: 0, DataSetMetrics: [] });
    http
      .expectOne((r) => r.url.includes('rmm/records') && r.url.includes('type='))
      .flush({ ResultData: [] });

    expect(detail).toBeNull();
    http.verify();
  });
});

/** Verifies a page-1 failure surfaces datasetError and degrades to an empty list. */
describe('MetricsService dataset load failure', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('sets datasetError and emits [] when the first page fails', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    let emitted: unknown[] | undefined;
    jest.useFakeTimers();
    try {
      svc.datasetMetrics$.subscribe((d) => (emitted = d));

      // Page 1 is retried twice (after 1s, then 2s) before the load gives up; fail every attempt.
      for (let attempt = 0; attempt < 3; attempt++) {
        http
          .expectOne((r) => r.url.includes('usagemetrics/records'))
          .flush('boom', { status: 500, statusText: 'Server Error' });
        jest.advanceTimersByTime(2000);
      }

      expect(svc.datasetError()).toBe(true);
      expect(emitted).toEqual([]);
      expect(svc.refreshing()).toBe(false); // finalize() always clears the spinner
      http.verify();
    } finally {
      jest.useRealTimers();
    }
  });
});

/** Verifies the DataCite DOI-resolution check (200 keep, 404 drop, other errors inconclusive-keep). */
describe('MetricsService doiResolves', () => {
  const DC = 'api.datacite.org/dois/';

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('returns false immediately for an empty DOI (no HTTP)', () => {
    const http = configure();
    let ok: boolean | undefined;
    TestBed.inject(MetricsService).doiResolves('').subscribe((v) => (ok = v));
    http.expectNone(() => true);
    expect(ok).toBe(false);
  });

  it('returns true when DataCite returns the DOI (200)', () => {
    const http = configure();
    let ok: boolean | undefined;
    TestBed.inject(MetricsService).doiResolves('10.18434/mds2-2388').subscribe((v) => (ok = v));
    http.expectOne((r) => r.url.includes(DC + '10.18434/mds2-2388')).flush({ data: {} });
    expect(ok).toBe(true);
    http.verify();
  });

  it('returns false when DataCite does not know the DOI (404)', () => {
    const http = configure();
    let ok: boolean | undefined;
    TestBed.inject(MetricsService).doiResolves('10.1/missing').subscribe((v) => (ok = v));
    http
      .expectOne((r) => r.url.includes(DC + '10.1/missing'))
      .flush(null, { status: 404, statusText: 'Not Found' });
    expect(ok).toBe(false);
    http.verify();
  });

  it('returns true on an inconclusive error (5xx) rather than hiding the dataset', () => {
    const http = configure();
    let ok: boolean | undefined;
    TestBed.inject(MetricsService).doiResolves('10.1/flaky').subscribe((v) => (ok = v));
    http
      .expectOne((r) => r.url.includes(DC + '10.1/flaky'))
      .flush(null, { status: 503, statusText: 'Service Unavailable' });
    expect(ok).toBe(true);
    http.verify();
  });

  it('caches the result per DOI (second call makes no HTTP request)', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.doiResolves('10.1/x').subscribe();
    http.expectOne((r) => r.url.includes(DC + '10.1/x')).flush({ data: {} });

    let ok: boolean | undefined;
    svc.doiResolves('10.1/x').subscribe((v) => (ok = v));
    http.expectNone((r) => r.url.includes(DC + '10.1/x'));
    expect(ok).toBe(true);
    http.verify();
  });
});

/** Verifies the no-flash reveal: a saved copy of the monthly totals -> ready flips true in the constructor. */
describe('MetricsService no-flash reveal', () => {
  const REPO_KEY = 'metrics.repo.v1';
  const LIST_KEY = 'metrics.datasets.v1';

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('is ready synchronously (no subscription) when the monthly totals are saved', () => {
    const envelope = (data: unknown) => JSON.stringify({ v: 2, savedAt: Date.now(), data });
    localStorage.setItem(REPO_KEY, envelope([{ month_year: 'January 2025' }]));
    localStorage.setItem(LIST_KEY, envelope([{ ediid: 'a', record_download: 1 }]));

    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    expect(TestBed.inject(MetricsService).ready()).toBe(true);
  });
});

/** Verifies dedupe edge cases: rows without an ediid are kept, and ties break by recency. */
describe('MetricsService dedupe edges', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('drops rows without a real dataset id and, on equal downloads, keeps the more recent row', () => {
    const http = configure();
    let emitted: any[] | undefined;
    TestBed.inject(MetricsService).datasetMetrics$.subscribe((d) => (emitted = d));

    // Multi-page (count 101 > page size 100) so dedupeByEdiid runs.
    http
      .expectOne((r) => r.url.includes('usagemetrics/records') && r.params.get('page') === '1')
      .flush({
        DataSetMetricsCount: 101,
        DataSetMetrics: [
          { ediid: 'ark:/88434/tie', record_download: 7, last_time_logged: '2026-01-01T00:00:00' },
          { record_download: 3 }, // no ediid -> dropped by cleanDatasets
        ],
      });
    http
      .expectOne((r) => r.url.includes('usagemetrics/records') && r.params.get('page') === '2')
      .flush({
        DataSetMetricsCount: 101,
        DataSetMetrics: [
          // Same downloads as page-1 'tie' but newer -> wins on the recency tie-break.
          { ediid: 'ark:/88434/tie', record_download: 7, last_time_logged: '2026-06-01T00:00:00' },
        ],
      });

    const tie = emitted?.find((r) => r.ediid === 'ark:/88434/tie');
    const noId = emitted?.filter((r) => !r.ediid);
    expect(tie?.last_time_logged).toBe('2026-06-01T00:00:00');
    expect(noId?.length).toBe(0); // non-dataset rows are cleaned out
    http.verify();
  });
});

/** Verifies the 10-minute auto-refresh timer actually refetches the base data. */
describe('MetricsService auto-refresh', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    jest.useFakeTimers();
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    jest.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  it('refetches repo metrics when the auto-refresh timer fires (~10 min)', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.repoMetrics$.subscribe();

    // Initial load.
    http
      .expectOne((r) => r.url.includes('usagemetrics/repo'))
      .flush({ RepoMetrics: [{ month_year: 'January 2025', total_size: 1, success_download: 1, unique_users: 1 }] });

    // Advance past the refresh interval -> the timer should trigger a soft refetch.
    jest.advanceTimersByTime(10 * 60 * 1000 + 100);
    http
      .expectOne((r) => r.url.includes('usagemetrics/repo'))
      .flush({ RepoMetrics: [] });

    http.verify();
  });

  it('refetches when the tab becomes visible after the data has gone stale', () => {
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.repoMetrics$.subscribe();

    http
      .expectOne((r) => r.url.includes('usagemetrics/repo'))
      .flush({ RepoMetrics: [{ month_year: 'January 2025', total_size: 1, success_download: 1, unique_users: 1 }] });

    // Jump the wall clock past the interval WITHOUT firing the timer (as a frozen background tab would).
    jest.setSystemTime(new Date('2026-01-01T00:11:00Z'));

    // Returning to the tab should trigger a refetch because the data is now stale.
    document.dispatchEvent(new Event('visibilitychange'));
    http
      .expectOne((r) => r.url.includes('usagemetrics/repo'))
      .flush({ RepoMetrics: [] });

    http.verify();
  });
});

/** Verifies the graceful "nothing to show" flag that drives the dashboard/collections retry state. */
describe('MetricsService baseUnavailable', () => {
  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('is true only when both the repo and dataset loads have errored', () => {
    configure();
    const svc = TestBed.inject(MetricsService);

    expect(svc.baseUnavailable()).toBe(false);

    svc.repoError.set(true);
    expect(svc.baseUnavailable()).toBe(false); // one source failing is a partial failure, not total

    svc.datasetError.set(true);
    expect(svc.baseUnavailable()).toBe(true); // both failed with no data -> show the retry state

    svc.repoError.set(false);
    expect(svc.baseUnavailable()).toBe(false); // recovered
  });
});

/** Verifies how the service reacts to the server rate limiting it (HTTP 429). */
describe('MetricsService rate limiting', () => {
  const COLLECTIONS_KEY = 'metrics.collections.v1';
  const repoRow = { month_year: 'January 2025', total_size: 1, success_download: 1, unique_users: 1 };

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  /** What the RMM gate does when a 429 comes back (the interceptor isn't installed in these tests). */
  function rateLimit(seconds = 5) {
    TestBed.inject(RmmGateService).noteLimited(
      new HttpErrorResponse({ status: 429, headers: new HttpHeaders({ 'Retry-After': String(seconds) }) }),
      1,
    );
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    jest.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  it('says "busy" instead of "failed" when the load failed because of a rate limit', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.repoMetrics$.subscribe();
    expect(svc.loadErrorText()).toBe(FAILED_MESSAGE);

    rateLimit(5);
    // A 429 that outlasted the gate's own retries: not retried again here (no extra load).
    http.expectOne((r) => r.url.includes('usagemetrics/repo')).flush('slow down', { status: 429, statusText: 'Too Many Requests' });
    jest.advanceTimersByTime(10_000);
    http.expectNone((r) => r.url.includes('usagemetrics/repo'));

    expect(svc.repoError()).toBe(true);
    expect(svc.busy()).toBe(true);
    expect(svc.loadErrorText()).toBe(BUSY_MESSAGE);
    expect(svc.retryAt()).toBe(Date.now() - 10_000 + 5000);
    http.verify();
  });

  it('marks the dataset list incomplete (a partial load) when a later page fails', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    let rows: unknown[] | undefined;
    svc.datasetMetrics$.subscribe((d) => (rows = d));

    // Page 1 says there are 2 pages.
    http.expectOne((r) => r.url.includes('usagemetrics/records') && r.params.get('page') === '1').flush({
      DataSetMetricsCount: 150,
      DataSetMetrics: [{ ediid: 'ark:/88434/mds2-a', record_download: 1 }],
    });
    // Page 2 is rate limited.
    http
      .expectOne((r) => r.params.get('page') === '2')
      .flush('slow down', { status: 429, statusText: 'Too Many Requests' });

    expect(rows?.length).toBe(1);
    expect(svc.datasetIncomplete()).toBe(true);
    expect(svc.datasetError()).toBe(false);
    expect(svc.partial()).toBe(true);
    http.verify();
  });

  it('does not keep a failed record lookup, so the next request tries again', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);

    svc.record('ark:/x').subscribe();
    http.expectOne((r) => r.url.includes('records/ark:/x')).flush('slow down', { status: 429, statusText: 'Too Many Requests' });

    let rec: unknown;
    svc.record('ark:/x').subscribe((r) => (rec = r));
    http.expectOne((r) => r.url.includes('records/ark:/x')).flush({ ResultData: [{ ediid: 'ark:/x', title: 'X' }] });
    expect(rec).toEqual({ ediid: 'ark:/x', title: 'X' });
    http.verify();
  });

  it('does not cache a collection with no members when its member query fails', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    let memberships: unknown[] | undefined;
    svc.collectionMemberships$.subscribe((m) => (memberships = m));

    http
      .expectOne((r) => r.url.includes('rmm/records') && r.url.includes('type='))
      .flush({ ResultData: [{ '@id': 'col1', title: 'One', ediid: 'e1' }] });
    http.expectOne((r) => r.url.includes('isPartOf')).flush('slow down', { status: 429, statusText: 'Too Many Requests' });

    expect(memberships).toEqual([]);
    expect(localStorage.getItem(COLLECTIONS_KEY)).toBeNull();
    http.verify();
  });

  it('falls back to the last cached collections when the fetch fails', () => {
    const cached = [{ id: 'col1', title: 'One Collection', members: ['ark:/88434/a'] }];
    // Stale (older than the 24h TTL) so a passive load refetches.
    localStorage.setItem(COLLECTIONS_KEY, JSON.stringify({ v: 2, savedAt: Date.now() - 3 * 864e5, data: cached }));
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    let memberships: unknown[] | undefined;
    svc.collectionMemberships$.subscribe((m) => (memberships = m));

    http
      .expectOne((r) => r.url.includes('rmm/records') && r.url.includes('type='))
      .flush('slow down', { status: 429, statusText: 'Too Many Requests' });

    expect(memberships).toEqual(cached);
    http.verify();
  });

  it('holds off auto-refresh for a while after a rate limit', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.repoMetrics$.subscribe();
    http.expectOne((r) => r.url.includes('usagemetrics/repo')).flush({ RepoMetrics: [repoRow] });

    // Rate limited 9 minutes in; the 10-minute auto-refresh must wait out the cooldown.
    jest.advanceTimersByTime(9 * 60 * 1000);
    rateLimit(5);
    jest.advanceTimersByTime(2 * 60 * 1000);
    http.expectNone((r) => r.url.includes('usagemetrics/repo'));

    // Cooldown (5 minutes from the rate limit) is over at the 14-minute staleness check: refetch.
    jest.advanceTimersByTime(3 * 60 * 1000);
    http.expectOne((r) => r.url.includes('usagemetrics/repo')).flush({ RepoMetrics: [repoRow] });
    http.verify();
  });
});

/**
 * Verifies the saved-copy flow (show the last copy at once, update it in the background) and the
 * early reveal (the dashboard shows once the monthly totals are in).
 */
describe('MetricsService saved copies and early reveal', () => {
  const REPO_KEY = 'metrics.repo.v1';
  const LIST_KEY = 'metrics.datasets.v1';
  const CATALOG_KEY = 'metrics.catalog.v3';
  const HOUR = 60 * 60 * 1000;
  const save = (key: string, data: unknown, ageMs: number) =>
    localStorage.setItem(key, JSON.stringify({ v: 2, savedAt: Date.now() - ageMs, data }));
  const isRepo = (r: { url: string }) => r.url.includes('usagemetrics/repo');
  const isList = (r: { url: string }) => r.url.includes('usagemetrics/records');
  const isCatalog = (r: { url: string }) => r.url.includes('/rmm/records') || /\/records\?|\/records$/.test(r.url);
  const oneMonth = (month_year: string) => [{ month_year, total_size: 1, success_download: 1, unique_users: 1 }];
  const listPage = (ediid: string) => ({ DataSetMetricsCount: 1, DataSetMetrics: [{ ediid, record_download: 1 }] });

  function configure() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return TestBed.inject(HttpTestingController);
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('shows a stale saved copy at once, then replaces it with the new data', () => {
    save(REPO_KEY, oneMonth('January 2026'), 3 * HOUR);
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    expect(svc.ready()).toBe(true); // revealed before any request

    const seen: string[] = [];
    svc.repoMetrics$.subscribe((rows) => seen.push(rows[0]?.month_year));
    expect(seen).toEqual(['January 2026']);
    expect(svc.updating()).toBe(true);
    expect(svc.lastUpdated()!.getTime()).toBeLessThan(Date.now() - 2 * HOUR);

    http.expectOne(isRepo).flush({ RepoMetrics: oneMonth('November 2026') });
    expect(seen).toEqual(['January 2026', 'November 2026']);
    expect(svc.updating()).toBe(false);
    expect(Date.now() - svc.lastUpdated()!.getTime()).toBeLessThan(1000);
    http.verify();
  });

  it('keeps the saved copy quietly when the background update fails', () => {
    jest.useFakeTimers();
    try {
      save(LIST_KEY, [{ ediid: 'ark:/88434/mds2-a', record_download: 1 }], 3 * HOUR);
      const http = configure();
      const svc = TestBed.inject(MetricsService);
      let emissions = 0;
      svc.datasetMetrics$.subscribe(() => emissions++);
      expect(emissions).toBe(1);

      for (let attempt = 0; attempt < 3; attempt++) {
        http.expectOne(isList).flush('boom', { status: 500, statusText: 'Server Error' });
        jest.advanceTimersByTime(2000);
      }
      expect(emissions).toBe(1); // not emitted again, nothing flickers
      expect(svc.datasetError()).toBe(false);
      expect(svc.updating()).toBe(false);
      http.verify();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not fetch when the saved copy is still fresh', () => {
    save(REPO_KEY, oneMonth('November 2026'), 60 * 1000);
    const http = configure();
    TestBed.inject(MetricsService).repoMetrics$.subscribe();
    http.expectNone(isRepo);
  });

  it('does not show a copy older than a week', () => {
    save(REPO_KEY, oneMonth('January 2020'), 8 * 24 * HOUR);
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    expect(svc.ready()).toBe(false);
    const seen: string[] = [];
    svc.repoMetrics$.subscribe((rows) => seen.push(rows[0]?.month_year));
    expect(seen).toEqual([]);
    http.expectOne(isRepo).flush({ RepoMetrics: oneMonth('November 2026') });
    expect(seen).toEqual(['November 2026']);
  });

  it('reveals the dashboard once the monthly totals are in, before the dataset list', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.repoMetrics$.subscribe();
    svc.datasetMetrics$.subscribe();
    expect(svc.ready()).toBe(false);

    http.expectOne(isRepo).flush({ RepoMetrics: oneMonth('November 2026') });
    expect(svc.ready()).toBe(true);
    expect(svc.updating()).toBe(true); // the dataset list is still loading

    http.expectOne(isList).flush(listPage('ark:/88434/mds2-a'));
    expect(svc.updating()).toBe(false);
    http.verify();
  });

  it('when the monthly totals fail, waits for the dataset list before revealing', () => {
    jest.useFakeTimers();
    try {
      const http = configure();
      const svc = TestBed.inject(MetricsService);
      svc.repoMetrics$.subscribe();
      svc.datasetMetrics$.subscribe();
      for (let attempt = 0; attempt < 3; attempt++) {
        http.expectOne(isRepo).flush('boom', { status: 500, statusText: 'Server Error' });
        jest.advanceTimersByTime(2000);
      }
      expect(svc.ready()).toBe(false);
      http.expectOne(isList).flush(listPage('ark:/88434/mds2-a'));
      expect(svc.ready()).toBe(true);
      expect(svc.baseUnavailable()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fetches the catalog only after the dataset list on a first load', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    svc.datasetMetrics$.subscribe();
    svc.catalogRecords$.subscribe();
    const catalogReqs = () => http.match((r) => !isList(r) && !isRepo(r) && isCatalog(r));

    expect(catalogReqs()).toHaveLength(0);
    http.expectOne(isList).flush(listPage('ark:/88434/mds2-a'));
    const reqs = catalogReqs();
    expect(reqs).toHaveLength(1);
    reqs[0].flush({ ResultCount: 1, ResultData: [{ ediid: 'ark:/88434/mds2-a' }] });
    expect(localStorage.getItem(CATALOG_KEY)).toBeTruthy();
    http.verify();
  });
});

/** Verifies withTitles: failed lookups keep their rows (catalog title or ediid), missing records drop. */
describe('MetricsService withTitles', () => {
  const isRecord = (id: string) => (r: { url: string }) => r.url.endsWith(`/${id}`);
  function configure() {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    return TestBed.inject(HttpTestingController);
  }
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('tells a failed lookup apart from a missing record', () => {
    const http = configure();
    const svc = TestBed.inject(MetricsService);
    const rows = [{ ediid: 'ok' }, { ediid: 'gone' }, { ediid: 'busy' }, { ediid: 'cataloged' }];
    (svc as unknown as { rememberCatalogTitles(r: unknown[]): void }).rememberCatalogTitles([
      { ediid: 'cataloged', title: 'From the catalog' },
    ]);

    let out: { items: { ediid: string; title: string }[]; missing: number } | undefined;
    svc.withTitles(rows).subscribe((r) => (out = r));
    http.expectOne(isRecord('ok')).flush({ ResultData: [{ ediid: 'ok', title: 'Found' }] });
    http.expectOne(isRecord('gone')).flush({ ResultData: [] });
    http.expectOne(isRecord('busy')).flush('slow down', { status: 429, statusText: 'Too Many Requests' });
    http.expectOne(isRecord('cataloged')).flush('slow down', { status: 429, statusText: 'Too Many Requests' });

    expect(out?.items.map((i) => i.title)).toEqual(['Found', 'busy', 'From the catalog']);
    expect(out?.missing).toBe(1);
    http.verify();
  });

  it('returns nothing to do for an empty list', () => {
    configure();
    let out: unknown;
    TestBed.inject(MetricsService).withTitles([]).subscribe((r) => (out = r));
    expect(out).toEqual({ items: [], missing: 0 });
  });
});
