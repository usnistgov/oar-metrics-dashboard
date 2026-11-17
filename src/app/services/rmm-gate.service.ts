import { HttpErrorResponse, HttpEvent, HttpHeaders, HttpResponse } from '@angular/common/http';
import { Injectable, signal } from '@angular/core';
import { EMPTY, Observable, ReplaySubject, Subject, catchError, concatMap, defer, map, mergeMap, of, tap, throwError, timer } from 'rxjs';

/** Gap between RMM requests: about 8 per second, under the gateway's limit of about 10. */
export const REQUEST_GAP_MS = 120;
/** Longest pause we will sit through. If the server asks for longer, fail fast and tell the user. */
export const MAX_PAUSE_MS = 20_000;
/** Backoff when a 429 or 503 comes without a usable Retry-After: 1s, 2s, 4s, 8s. */
export const BACKOFF_BASE_MS = 1_000;
/**
 * How long the server may keep refusing (no successful response at all) before we stop waiting.
 * After that, requests queued during a pause fail at once so the page can say "busy, try again"
 * instead of sitting on the loading screen; one request per pause still goes out to see whether the
 * server has recovered. A short burst of 429s is shorter than this and is simply waited out.
 */
export const RATE_LIMIT_PATIENCE_MS = 20_000;

interface QueueItem {
  run: () => Observable<HttpEvent<unknown>>;
  out: ReplaySubject<HttpEvent<unknown>>;
}

/** True for the statuses that mean "slow down": 429 Too Many Requests and 503 Service Unavailable. */
export function isRateLimit(err: unknown): boolean {
  return err instanceof HttpErrorResponse && (err.status === 429 || err.status === 503);
}

/**
 * Milliseconds to wait from a Retry-After header, which is either a number of seconds or an HTTP
 * date. Returns null when the header is missing or unreadable.
 */
export function retryAfterMs(headers: HttpHeaders | null | undefined, now = Date.now()): number | null {
  const value = headers?.get('Retry-After')?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value); // HTTP dates are a standard format every browser reads
  return isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * The single gate every RMM request goes through (see rmmThrottleInterceptor).
 *
 * - Requests are sent one at a time, REQUEST_GAP_MS apart, so a dashboard load that fans out into
 *   dozens of paged calls stays under the gateway's rate limit.
 * - When the server answers 429 or 503, the whole gate pauses for as long as its Retry-After header
 *   asks (or a growing backoff), so the other queued requests wait instead of each hitting the limit
 *   again. Retries go back through the same gate.
 * - If the server asks for a pause longer than MAX_PAUSE_MS, or has refused everything for longer
 *   than RATE_LIMIT_PATIENCE_MS, waiting would only make the page look frozen, so requests queued
 *   during the pause fail straight away with a 429 and the UI says to try again later.
 *
 * The signals let the UI explain what is happening instead of showing a generic failure.
 */
@Injectable({ providedIn: 'root' })
export class RmmGateService {
  /** No request is sent before this time (epoch ms). */
  private pausedUntil = 0;
  /** When the server started refusing (first 429 or 503 since the last success); 0 when fine. */
  private limitedSince = 0;
  private readonly queue$ = new Subject<QueueItem>();

  /** True from a 429 or 503 until the next successful RMM response. */
  readonly limited = signal(false);
  /** When the server said we may try again (epoch ms); 0 if not limited. */
  readonly retryAt = signal(0);
  /** When the last 429 or 503 arrived (epoch ms); 0 if never. Tells "busy" failures from others. */
  readonly lastLimitedAt = signal(0);

  constructor() {
    this.queue$
      .pipe(
        concatMap((item) => this.waitTurn().pipe(map(() => item), catchError((err) => (item.out.error(err), EMPTY)))),
        mergeMap(({ run, out }) =>
          run().pipe(
            tap({
              next: (e) => {
                if (e instanceof HttpResponse) this.noteOk();
                out.next(e);
              },
              error: (e) => out.error(e),
              complete: () => out.complete(),
            }),
            catchError(() => EMPTY), // already forwarded to `out`; keep the queue alive
          ),
        ),
      )
      .subscribe();
  }

  /** Queue a request; it is sent when the gate allows. */
  enqueue(run: () => Observable<HttpEvent<unknown>>): Observable<HttpEvent<unknown>> {
    return defer(() => {
      const out = new ReplaySubject<HttpEvent<unknown>>();
      this.queue$.next({ run, out });
      return out.asObservable();
    });
  }

  /**
   * Record a 429 or 503 and pause the gate. `attempt` (1-based) sets the backoff when the server
   * gives no Retry-After. Returns false when the request should give up instead of retrying: the
   * requested pause is too long, or the server has been refusing for longer than our patience.
   */
  noteLimited(err: HttpErrorResponse, attempt: number): boolean {
    const now = Date.now();
    const wait = retryAfterMs(err.headers, now) ?? BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
    this.pausedUntil = Math.max(this.pausedUntil, now + wait);
    if (!this.limitedSince) this.limitedSince = now;
    this.limited.set(true);
    this.lastLimitedAt.set(now);
    this.retryAt.set(this.pausedUntil);
    return wait <= MAX_PAUSE_MS && !this.outOfPatience(now);
  }

  private noteOk(): void {
    this.limitedSince = 0;
    if (this.limited()) {
      this.limited.set(false);
      this.retryAt.set(0);
    }
  }

  private outOfPatience(now: number): boolean {
    return this.limitedSince > 0 && now - this.limitedSince >= RATE_LIMIT_PATIENCE_MS;
  }

  /** Waits out any pause plus the normal gap; errors at once if the pause is too long to wait. */
  private waitTurn(): Observable<unknown> {
    return defer(() => {
      const now = Date.now();
      const pause = this.pausedUntil - now;
      if (pause > MAX_PAUSE_MS || (pause > 0 && this.outOfPatience(now))) {
        return throwError(
          () => new HttpErrorResponse({ status: 429, statusText: 'Too Many Requests (paused by the client)' }),
        );
      }
      // A small random spread so requests released together after a pause don't arrive as one burst.
      if (pause > 0) return timer(pause + Math.random() * 250).pipe(concatMap(() => this.waitTurn()));
      // Check again after the gap: a 429 may have paused the gate while this request was waiting.
      return timer(REQUEST_GAP_MS).pipe(concatMap(() => (this.pausedUntil > Date.now() ? this.waitTurn() : of(0))));
    });
  }
}
