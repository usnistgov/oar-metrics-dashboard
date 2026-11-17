import { HttpErrorResponse, HttpEvent, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Observable, catchError, throwError } from 'rxjs';
import { RmmGateService, isRateLimit } from './rmm-gate.service';

/** Retries for a 429 or 503 before giving up (each one waits out the server's Retry-After). */
export const MAX_RATE_LIMIT_RETRIES = 4;

/**
 * Sends every /rmm request through {@link RmmGateService}, which spaces requests out and pauses all
 * of them when the server says "too many requests". A 429 or 503 is retried through the same gate,
 * up to MAX_RATE_LIMIT_RETRIES times, until the gate runs out of patience (see RATE_LIMIT_PATIENCE_MS).
 * Other errors pass straight back to the caller. Non-/rmm requests are not touched.
 */
export const rmmThrottleInterceptor: HttpInterceptorFn = (req, next) => {
  if (!/\/rmm(\/|\?|$)/.test(req.url)) return next(req);
  const gate = inject(RmmGateService);

  const attempt = (n: number): Observable<HttpEvent<unknown>> =>
    gate.enqueue(() => next(req)).pipe(
      catchError((err: unknown) => {
        if (!isRateLimit(err)) return throwError(() => err);
        // Always pause the whole gate (even when giving up here, so other requests back off too).
        const keepTrying = gate.noteLimited(err as HttpErrorResponse, n);
        return keepTrying && n <= MAX_RATE_LIMIT_RETRIES ? attempt(n + 1) : throwError(() => err);
      }),
    );
  return attempt(1);
};
