import { TestBed } from '@angular/core/testing';
import { HttpClient, HttpErrorResponse, HttpHeaders, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { MAX_RATE_LIMIT_RETRIES, rmmThrottleInterceptor } from './rmm-throttle.interceptor';
import { MAX_PAUSE_MS, RATE_LIMIT_PATIENCE_MS, REQUEST_GAP_MS, RmmGateService, isRateLimit, retryAfterMs } from './rmm-gate.service';

const TOO_MANY = { status: 429, statusText: 'Too Many Requests' };

describe('retryAfterMs', () => {
  const now = Date.parse('2026-11-17T12:00:00Z');

  it('reads a number of seconds', () => {
    expect(retryAfterMs(new HttpHeaders({ 'Retry-After': '6' }), now)).toBe(6000);
    expect(retryAfterMs(new HttpHeaders({ 'Retry-After': ' 0 ' }), now)).toBe(0);
  });

  it('reads an HTTP date', () => {
    expect(retryAfterMs(new HttpHeaders({ 'Retry-After': 'Tue, 17 Nov 2026 12:00:30 GMT' }), now)).toBe(30_000);
    expect(retryAfterMs(new HttpHeaders({ 'Retry-After': 'Tue, 17 Nov 2026 11:00:00 GMT' }), now)).toBe(0);
  });

  it('returns null when missing or unreadable', () => {
    expect(retryAfterMs(new HttpHeaders(), now)).toBeNull();
    expect(retryAfterMs(new HttpHeaders({ 'Retry-After': 'soon' }), now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });
});

describe('isRateLimit', () => {
  it('is true only for 429 and 503 HTTP errors', () => {
    expect(isRateLimit(new HttpErrorResponse({ status: 429 }))).toBe(true);
    expect(isRateLimit(new HttpErrorResponse({ status: 503 }))).toBe(true);
    expect(isRateLimit(new HttpErrorResponse({ status: 500 }))).toBe(false);
    expect(isRateLimit(new Error('429'))).toBe(false);
  });
});

describe('rmmThrottleInterceptor', () => {
  let http: HttpClient;
  let ctrl: HttpTestingController;
  let gate: RmmGateService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    jest.spyOn(Math, 'random').mockReturnValue(0); // no jitter, so timings are exact
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withInterceptors([rmmThrottleInterceptor])), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpClient);
    ctrl = TestBed.inject(HttpTestingController);
    gate = TestBed.inject(RmmGateService);
  });

  afterEach(() => {
    ctrl.verify();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  /** Requests to `url` currently waiting for a response. */
  const pending = (url: string) => ctrl.match((r) => r.url === url);

  it('leaves non-RMM requests alone', () => {
    http.get('https://api.datacite.org/dois/x').subscribe();
    ctrl.expectOne('https://api.datacite.org/dois/x').flush({});
  });

  it('spaces RMM requests out by the request gap', () => {
    http.get('/rmm/a').subscribe();
    http.get('/rmm/b').subscribe();
    expect(pending('/rmm/a')).toHaveLength(0);

    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush({});
    expect(pending('/rmm/b')).toHaveLength(0);

    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/b')[0].flush({});
  });

  it('on a 429 pauses every queued request for the Retry-After time, then retries', () => {
    let a: unknown;
    let b: unknown;
    http.get('/rmm/a').subscribe((v) => (a = v));
    http.get('/rmm/b').subscribe((v) => (b = v));

    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': '3' } });

    expect(gate.limited()).toBe(true);
    expect(gate.retryAt()).toBe(Date.now() + 3000);

    // Nothing at all is sent during the pause, including the other queued request.
    jest.advanceTimersByTime(2900);
    expect(pending('/rmm/a')).toHaveLength(0);
    expect(pending('/rmm/b')).toHaveLength(0);

    // After the pause the queue resumes in order, one gap apart.
    jest.advanceTimersByTime(100 + REQUEST_GAP_MS);
    pending('/rmm/b')[0].flush({ ok: 'b' });
    expect(gate.limited()).toBe(false); // a success clears the busy state
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush({ ok: 'a' });

    expect(a).toEqual({ ok: 'a' });
    expect(b).toEqual({ ok: 'b' });
    expect(gate.lastLimitedAt()).toBeGreaterThan(0);
  });

  it('backs off 1s, 2s, 4s when the server gives no Retry-After', () => {
    http.get('/rmm/a').subscribe({ error: () => undefined });
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush('slow down', TOO_MANY);

    for (const wait of [1000, 2000]) {
      jest.advanceTimersByTime(wait - 1);
      expect(pending('/rmm/a')).toHaveLength(0);
      jest.advanceTimersByTime(1 + REQUEST_GAP_MS);
      pending('/rmm/a')[0].flush('slow down', TOO_MANY);
    }
    jest.advanceTimersByTime(4000 + REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush({});
  });

  it(`gives up after ${MAX_RATE_LIMIT_RETRIES} retries and passes the 429 on`, () => {
    let error: HttpErrorResponse | undefined;
    http.get('/rmm/a').subscribe({ error: (e) => (error = e) });

    for (let i = 0; i <= MAX_RATE_LIMIT_RETRIES; i++) {
      jest.advanceTimersByTime(REQUEST_GAP_MS + 1000);
      pending('/rmm/a')[0].flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': '1' } });
    }
    expect(error?.status).toBe(429);
    jest.advanceTimersByTime(5000);
    expect(pending('/rmm/a')).toHaveLength(0);
  });

  it(`once the server has refused everything for ${RATE_LIMIT_PATIENCE_MS / 1000}s, stops waiting so the user hears about it`, () => {
    let errorA: HttpErrorResponse | undefined;
    let errorB: HttpErrorResponse | undefined;
    http.get('/rmm/a').subscribe({ error: (e) => (errorA = e) });
    http.get('/rmm/b').subscribe({ error: (e) => (errorB = e) });
    jest.advanceTimersByTime(REQUEST_GAP_MS);

    // Retry-After 6s, refused every time: a and b take turns, one request per pause.
    let sent = 0;
    while (!(errorA && errorB) && sent < 10) {
      const req = [...pending('/rmm/a'), ...pending('/rmm/b')][0];
      if (req) {
        req.flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': '6' } });
        sent++;
      }
      jest.advanceTimersByTime(6000 + REQUEST_GAP_MS);
    }
    // Requests at about 0s, 6s, 12s, 18s, 24s: the one at 24s is past the 20s patience, and the other
    // request, waiting in the pause, fails at once instead of being sent again.
    expect(errorA?.status).toBe(429);
    expect(errorB?.status).toBe(429);
    expect(sent).toBe(5);
  });

  it('a success resets the patience', () => {
    http.get('/rmm/a').subscribe();
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': '15' } });
    jest.advanceTimersByTime(15_000 + REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush({});
    expect(gate.limited()).toBe(false);

    // Much later, a fresh 429 is waited out again (the earlier one doesn't count against patience).
    jest.advanceTimersByTime(60_000);
    let ok = false;
    http.get('/rmm/b').subscribe(() => (ok = true));
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/b')[0].flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': '3' } });
    jest.advanceTimersByTime(3000 + REQUEST_GAP_MS);
    pending('/rmm/b')[0].flush({});
    expect(ok).toBe(true);
  });

  it('fails fast, without waiting, when the server asks for a pause longer than we will wait', () => {
    let first: HttpErrorResponse | undefined;
    let later: HttpErrorResponse | undefined;
    http.get('/rmm/a').subscribe({ error: (e) => (first = e) });
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush('slow down', { ...TOO_MANY, headers: { 'Retry-After': String(MAX_PAUSE_MS / 1000 + 40) } });
    expect(first?.status).toBe(429);

    // A new request during that pause errors at once, with no network call.
    http.get('/rmm/b').subscribe({ error: (e) => (later = e) });
    jest.advanceTimersByTime(0);
    expect(later?.status).toBe(429);
    expect(pending('/rmm/b')).toHaveLength(0);
    expect(gate.retryAt()).toBe(Date.now() + MAX_PAUSE_MS + 40_000);
  });

  it('does not retry other errors', () => {
    let error: HttpErrorResponse | undefined;
    http.get('/rmm/a').subscribe({ error: (e) => (error = e) });
    jest.advanceTimersByTime(REQUEST_GAP_MS);
    pending('/rmm/a')[0].flush('boom', { status: 500, statusText: 'Server Error' });
    expect(error?.status).toBe(500);
    expect(gate.limited()).toBe(false);
    jest.advanceTimersByTime(10_000);
    expect(pending('/rmm/a')).toHaveLength(0);
  });
});
