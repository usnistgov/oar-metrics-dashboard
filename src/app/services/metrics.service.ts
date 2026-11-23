import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import {
  BehaviorSubject,
  EMPTY,
  Observable,
  catchError,
  combineLatest,
  concat,
  concatMap,
  defer,
  finalize,
  first,
  from,
  filter,
  forkJoin,
  map,
  mergeMap,
  of,
  pairwise,
  retry,
  merge,
  share,
  shareReplay,
  switchMap,
  tap,
  throwError,
  timeout,
  timer,
  toArray,
} from 'rxjs';
import { ConfigService } from './config.service';
import { RmmGateService, isRateLimit } from './rmm-gate.service';
import {
  CatalogCoverage,
  CatalogQueryResponse,
  CollectionDetail,
  CollectionMembership,
  CollectionMetric,
  DataSetMetric,
  DataSetMetricsResponse,
  DatasetSearchResult,
  RecordResult,
  RecordsResponse,
  RepoMetric,
  RepoMetricsResponse,
} from '../models/metrics.models';
import { buildCollectionDetail, rollupCollections } from '../collection-stats';

/** How a (re)load was triggered. */
type RefreshKind =
  | 'passive' // initial load / bootstrap - reuse persisted caches if still fresh
  | 'soft'    // auto-refresh tick - refetch the base lists, KEEP the record cache
  | 'hard';   // manual refresh - refetch everything and DROP all caches

/**
 * Retry for failures that may be temporary (network blips, server errors, timeouts): twice, after
 * 1s then 2s. A 429 or 503 is not retried here, because the RMM gate already waited out the
 * server's Retry-After and retried it; retrying again would only add load to a busy server.
 */
const retryTransient = <T>() =>
  retry<T>({
    count: 2,
    delay: (err: unknown, attempt: number) => (isRateLimit(err) ? throwError(() => err) : timer(1000 * Math.pow(2, attempt - 1))),
  });

/** After the server rate-limits us, auto-refresh waits this long before trying again. */
const AUTO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Oldest saved copy of the base lists we will show while a new copy loads. Older than this, the
 * figures are too far out of date to put on screen, so the first load waits for the server instead.
 */
export const SAVED_COPY_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** A value read back from storage, with when it was saved (epoch ms). */
interface Saved<T> {
  savedAt: number;
  data: T;
}

/** Card message when data failed to load because the server is rate limiting. */
export const BUSY_MESSAGE = 'The metrics service is busy. Try again in a minute.';
/** Card message for any other load failure. */
export const FAILED_MESSAGE = 'Failed to load data.';
/** Note under a list whose dataset titles could not all be loaded because of rate limiting. */
export const TITLES_BUSY_MESSAGE = "Some titles couldn't be loaded because the metrics service is busy. They will fill in once it recovers.";
/** The same note for any other failure. */
export const TITLES_FAILED_MESSAGE = "Some titles couldn't be loaded. Refresh to try again.";

/**
 * Result of looking up one dataset's record. `failed` means the lookup itself did not work (server
 * busy or down), which is different from a dataset that has no record (`record` null, not failed).
 */
export interface RecordLookup {
  record: RecordResult | null;
  failed: boolean;
}

/** Rows with their titles, and how many titles could not be loaded (see MetricsService.withTitles). */
export interface TitledRows<T> {
  items: Array<T & { title: string }>;
  missing: number;
}

/**
 * Single source of truth for all dashboard data.
 *
 * - Base data is fetched once and shared via `shareReplay`; widgets read the same response.
 * - The full dataset list (`/usagemetrics/records`) is paginated and sorted client-side (the server
 *   sort is broken - see `docs/oar-rmm-metrics-sort-bug.md` / {@link fetchAllDatasets}).
 * - Per-dataset metadata (`/records/{ediid}`) is cached per ediid (resolves title/doi/theme/topic).
 *
 * Everything is saved in `localStorage`, so a reload, a new tab or a visit the next day starts from
 * the last copy instead of the multi-page fetch:
 * - Record metadata: static, kept for a day.
 * - Base lists (monthly totals, dataset list, catalog): shown straight away from the saved copy. If
 *   that copy is older than {@link REFRESH_MS}, a new one is fetched in the background and replaces
 *   it when it arrives; the header says "Updating" meanwhile. Copies older than SAVED_COPY_MAX_MS are
 *   not shown.
 *
 * The dashboard appears as soon as the monthly totals are in (one request); cards that need the
 * dataset list show their own loading state until it arrives.
 *
 * Auto-refreshes every 10 minutes; the toolbar button calls {@link refresh} for a hard refresh.
 */
@Injectable({ providedIn: 'root' })
export class MetricsService {
  private http = inject(HttpClient);
  private config = inject(ConfigService);
  private gate = inject(RmmGateService);

  // Auto-refresh interval + base-list cache TTL, from runtime config (minutes), default 10, min 1.
  private readonly REFRESH_MS = Math.max(1, Number(this.config.get('autoRefreshMinutes')) || 10) * 60 * 1000;
  // How often to check whether the data has gone stale (cheap; only fetches when it is actually due).
  private readonly STALE_CHECK_MS = 60 * 1000;
  private readonly RECORD_TTL_MS = 24 * 60 * 60 * 1000; // persisted record metadata TTL (static data)
  // Per-request timeout. Must comfortably exceed the worst-case wait in the global RMM throttle
  // queue (many paged calls dispatched at ~8/s): the timeout clock starts when a request is queued,
  // so too small a value makes queued pages time out before they are sent and silently drop to empty
  // (partial catalog/dataset loads -> wrong totals).
  private readonly REQUEST_TIMEOUT_MS = 45_000;
  private readonly PAGE_SIZE = 100;                   // server's max page size
  private readonly PAGE_CONCURRENCY = 3;              // max parallel page requests while paginating (gentle on rate limits)

  private readonly MAX_PAGES = 50;                    // safety cap (50 * 100 = 5,000 datasets)

  // Storage. Bump STORE_VERSION when a payload shape changes (invalidates old caches).
  // v2: dataset list is now cleaned/normalized (junk + path/query rows dropped) before caching.
  private static readonly STORE_VERSION = 2;
  private static readonly REPO_KEY = 'metrics.repo.v1';
  private static readonly LIST_KEY = 'metrics.datasets.v1';
  private static readonly RECORDS_KEY = 'metrics.records.v1';
  private static readonly COLLECTIONS_KEY = 'metrics.collections.v1';
  private static readonly CATALOG_KEY = 'metrics.catalog.v3'; // v3: added @id to the projection

  /** NERDm `@type` that marks a resource as a collection (see docs/09-collections.md). */
  private static readonly COLLECTION_TYPE = 'nrda:ScienceTheme';
  private static readonly MAX_COLLECTION_MEMBERS = 500; // one page is plenty (largest collection ~79)


  private readonly repoUrl = this.config.get('apiURLRepo');
  private readonly usageUrl = this.config.get('apiURLUsageRecord');
  private readonly recordsUrl = this.config.get('apiURLRecords');
  private readonly dataciteApi = this.config.get('dataciteApi');

  /** Fires on first subscription and on every (auto/manual) refresh, carrying the trigger kind. */
  private readonly refresh$ = new BehaviorSubject<RefreshKind>('passive');

  /** In-flight / resolved record lookups, keyed by ediid (per session). */
  private readonly recordCache = new Map<string, Observable<RecordLookup>>();
  /** Titles from the latest catalog, by ediid and by @id: a fallback when a record lookup fails. */
  private catalogTitles = new Map<string, string>();
  /** Resolved record values mirrored to localStorage; hydrated once on startup. */
  private readonly persistedRecords = new Map<string, RecordResult>();
  private recordsFlushHandle?: ReturnType<typeof setTimeout>;
  private recordsDirty = false;

  /** In-flight / resolved "is this DOI registered in DataCite?" checks, keyed by bare DOI. */
  private readonly doiCache = new Map<string, Observable<boolean>>();

  /** When the base data was last (re)loaded - drives the toolbar "Updated …" indicator. */
  readonly lastUpdated = signal<Date | null>(null);
  readonly repoError = signal(false);
  readonly datasetError = signal(false);
  readonly catalogError = signal(false);
  /** True while a manual hard refresh is re-pulling the base data (drives the toolbar spinner). */
  readonly refreshing = signal(false);
  /**
   * Flips true once there is something to show: the monthly totals loaded (or, if they failed, the
   * dataset list settled). Drives the initial load screen.
   */
  readonly ready = signal(false);

  /** Base-list fetches currently running. */
  private readonly fetching = signal(0);
  /** True while new data is loading behind data already on screen (drives the header's "Updating"). */
  readonly updating = computed(() => this.fetching() > 0 && this.ready());

  /**
   * True when both base data sources (monthly repo + dataset list) settled with no data to show -
   * i.e. the load failed and there was no cached fallback. Drives the dashboard's graceful
   * "couldn't load, retry" state instead of revealing empty cards.
   */
  readonly baseUnavailable = computed(() => this.repoError() && this.datasetError());

  /** The dataset list or catalog loaded only some of its pages (and no complete cached copy existed). */
  readonly datasetIncomplete = signal(false);
  readonly catalogIncomplete = signal(false);

  /** When the current base load started (epoch ms); a rate limit after this explains its failures. */
  private readonly loadStartedAt = signal(0);

  /** True when the server rate-limited us during the current load: failures are "busy", not "broken". */
  readonly busy = computed(() => this.gate.lastLimitedAt() > 0 && this.gate.lastLimitedAt() >= this.loadStartedAt());

  /** The message cards show when their data failed to load. */
  readonly loadErrorText = computed(() => (this.busy() ? BUSY_MESSAGE : FAILED_MESSAGE));

  /** The note a list shows when some of its dataset titles could not be loaded. */
  readonly titlesMissingText = computed(() => (this.busy() ? TITLES_BUSY_MESSAGE : TITLES_FAILED_MESSAGE));

  /** When the server said we may try again (epoch ms), or 0. Drives the "Try again in Ns" countdowns. */
  readonly retryAt = this.gate.retryAt;

  /** True right now: the server answered "too many requests" and nothing has succeeded since. */
  readonly rateLimited = this.gate.limited;

  /**
   * Fires when the server starts answering again after rate limiting us. Cards whose title lookups
   * failed listen to it to try again, so the missing titles fill in without a refresh.
   */
  readonly recovered$: Observable<void> = toObservable(this.gate.limited).pipe(
    pairwise(),
    filter(([was, now]) => was && !now),
    map(() => undefined),
    share(),
  );

  /**
   * Some data loaded but some did not: one base source failed, or a list came back missing pages.
   * Drives the "figures may be incomplete" notice. Not set when everything failed (that state is
   * {@link baseUnavailable}, which replaces the whole page).
   */
  readonly partial = computed(
    () =>
      !this.baseUnavailable() &&
      (this.repoError() || this.datasetError() || this.datasetIncomplete() || this.catalogError() || this.catalogIncomplete()),
  );

  /**
   * Whether to reconcile usage against the catalog (fold ark @id / ediid / legacy-hex aliases to the
   * canonical ediid, merge + sum). Persisted; default on. Toggled from Settings. When off, the
   * reconciled stream passes the raw deduped usage through unchanged.
   */
  readonly reconcileEnabled = signal<boolean>(localStorage.getItem('metrics.reconcile.enabled') !== 'false');

  setReconcileEnabled(enabled: boolean): void {
    this.reconcileEnabled.set(enabled);
    localStorage.setItem('metrics.reconcile.enabled', String(enabled));
  }

  /** Monthly repository aggregates (size/downloads/users per month) - shared by the 3 charts. */
  readonly repoMetrics$: Observable<RepoMetric[]> = this.refresh$.pipe(
    switchMap((kind) => this.loadRepoMetrics(kind)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * The FULL dataset list - shared by most-popular / latest-downloads / science-domains / datacite.
   * Each widget sorts this client-side (downloads or recency) and slices the top-N it needs, so the
   * rankings are globally correct regardless of the server's (broken) sort.
   */
  readonly datasetMetrics$: Observable<DataSetMetric[]> = this.refresh$.pipe(
    switchMap((kind) => this.loadDatasets(kind)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * The full catalog trimmed to domain-bearing fields (ediid + topic + theme). Bulk-fetched in pages
   * and cached; powers the Science Domains card repo-wide (and per-collection by filtering on ediid),
   * instead of resolving records one-by-one. Lazy: only pulled once something subscribes.
   */
  readonly catalogRecords$: Observable<RecordResult[]> = this.refresh$.pipe(
    switchMap((kind) => this.loadCatalogRecords(kind)),
    tap((rows) => this.rememberCatalogTitles(rows)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Usage reconciled against the catalog: re-key each usage row to the record's canonical `ediid`
   * (the ingester logs usage under whichever id the download URL used - the ark @id, the ediid, or a
   * legacy hex), then merge rows that resolve to the same record, summing the counts. Fixes
   * double-counting and phantom off-catalog rows. Degrades to plain dedupe when the catalog is
   * unavailable. TEMPORARY client-side mitigation; the real fix belongs in the metrics ingester.
   */
  readonly reconciledDatasets$: Observable<DataSetMetric[]> = combineLatest([
    this.datasetMetrics$,
    this.catalogRecords$,
    toObservable(this.reconcileEnabled),
  ]).pipe(
    map(([usage, catalog, enabled]) => (enabled ? this.reconcileUsage(usage, catalog) : usage)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Catalog datasets with NO recorded usage: every catalog record whose ediid is absent from the
   * reconciled usage list. Published but never downloaded/logged. Powers the "Untracked Datasets"
   * card; sorted by title.
   */
  readonly untrackedDatasets$: Observable<RecordResult[]> = combineLatest([
    this.catalogRecords$,
    this.reconciledDatasets$,
  ]).pipe(
    map(([catalog, usage]) => {
      const tracked = new Set(usage.map((d) => d.ediid));
      return catalog
        .filter((r) => r.ediid && !tracked.has(r.ediid))
        .sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''));
    }),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Coverage of the published catalog by usage, computed on reconciled ids so aliases don't inflate
   * the gap. Drives the Untracked card's summary and the Datasets tracked KPI bar.
   */
  readonly catalogCoverage$: Observable<CatalogCoverage> = combineLatest([
    this.catalogRecords$,
    this.reconciledDatasets$,
  ]).pipe(
    map(([catalog, usage]) => {
      const tracked = new Set(usage.map((d) => d.ediid));
      const catalogIds = new Set(catalog.map((r) => r.ediid).filter(Boolean));
      const withUsage = catalog.filter((r) => r.ediid && tracked.has(r.ediid)).length;
      const offCatalog = usage.filter((d) => !catalogIds.has(d.ediid)).length;
      return {
        catalog: catalog.length,
        withUsage,
        untracked: catalog.length - withUsage,
        offCatalog,
        coverage: catalog.length ? withUsage / catalog.length : 0,
      };
    }),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Off-catalog datasets: reconciled usage rows whose canonical ediid is still NOT in the catalog
   * (genuinely withdrawn/removed). Sorted by downloads. Backs the off-catalog modal on the Untracked card.
   */
  readonly offCatalogDatasets$: Observable<DataSetMetric[]> = combineLatest([
    this.reconciledDatasets$,
    this.catalogRecords$,
  ]).pipe(
    map(([usage, catalog]) => {
      const catalogIds = new Set(catalog.map((r) => r.ediid).filter(Boolean));
      return usage
        .filter((d) => !catalogIds.has(d.ediid))
        .sort((a, b) => (b.record_download ?? 0) - (a.record_download ?? 0));
    }),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  private get usageFilesUrl(): string {
    return this.usageUrl.replace(/\/records$/, '/files');
  }

  /**
   * TEMP: find the catalog record that re-published a withdrawn dataset's files under a NEW id (a
   * rename not linked via @id, so reconciliation cannot fold it). Looks the dataset's files up in the
   * usage file-metrics, then searches the catalog for a record with a matching file component.
   * Returns the new @id/ediid or null. Called on demand (off-catalog modal), so it only fires when a
   * gap exists. Remove once the ingester stores canonical ediids.
   */
  republishedId(ediid: string): Observable<string | null> {
    return this.http.get<Record<string, unknown>>(`${this.usageFilesUrl}/${encodeURIComponent(ediid)}`).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      map((r) => {
        const arr = (r['FilesMetrics'] ?? r['FileMetrics'] ?? r['DataSetMetrics'] ?? r['ResultData'] ?? []) as Array<{
          filepath?: string;
          filePath?: string;
        }>;
        const rels = arr
          .map((f) => String(f.filepath ?? f.filePath ?? ''))
          .map((fp) => fp.replace(/^[^/]+\//, '')) // strip the "<ediid>/" prefix
          .filter((fp) => fp && fp !== ediid && !fp.endsWith('.sha256'));
        return Array.from(new Set(rels)).slice(0, 3);
      }),
      switchMap((rels) =>
        rels.length === 0
          ? of<string | null>(null)
          : from(rels).pipe(
              concatMap((rel) =>
                this.http
                  .get<{ ResultData?: RecordResult[] }>(this.recordsUrl, {
                    params: { 'components.filepath': rel, include: 'ediid,@id' },
                  })
                  .pipe(
                    timeout(this.REQUEST_TIMEOUT_MS),
                    map((res) => {
                      const rec = res?.ResultData?.[0];
                      return rec ? ((rec['@id'] ?? rec.ediid) ?? null) : null;
                    }),
                    catchError(() => of<string | null>(null)),
                  ),
              ),
              first((id): id is string => !!id, null),
            ),
      ),
      catchError(() => of<string | null>(null)),
    );
  }

  /**
   * Collections (`nrda:ScienceTheme`) and their member ediids. Membership is static/curated, so it's
   * cached in localStorage with a long TTL and only refetched on a hard refresh. See {@link fetchCollections}.
   */
  readonly collectionMemberships$: Observable<CollectionMembership[]> = this.refresh$.pipe(
    switchMap((kind) => this.loadCollections(kind)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Per-collection usage rollup - joins the membership map against the shared dataset list. Consumed
   * by the "Downloads by Collection" card. Recomputes whenever either source re-emits (e.g. refresh).
   */
  readonly collectionMetrics$: Observable<CollectionMetric[]> = combineLatest([
    this.collectionMemberships$,
    this.datasetMetrics$,
  ]).pipe(
    map(([memberships, datasets]) => rollupCollections(memberships, datasets)),
    shareReplay({ bufferSize: 1, refCount: false }),
  );

  /**
   * Drill-down detail for one collection (its rollup + joined member rows + repo share). Re-emits on
   * refresh. Emits `null` if the id isn't a known collection. The drawer resolves member titles via
   * {@link record}.
   */
  collectionDetail(id: string): Observable<CollectionDetail | null> {
    return combineLatest([this.collectionMemberships$, this.datasetMetrics$]).pipe(
      map(([memberships, datasets]) => {
        const membership = memberships.find((c) => c.id === id);
        return membership ? buildCollectionDetail(membership, datasets) : null;
      }),
    );
  }

  /** Initial-load-screen tracking: how the monthly totals went, and whether the dataset list settled. */
  private baseLoaded: { repo: 'pending' | 'ok' | 'failed'; dataset: boolean } = { repo: 'pending', dataset: false };

  constructor() {
    this.hydratePersistedRecords();

    // No-flash reveal: with a saved copy of the monthly totals, reveal before the first paint.
    // Otherwise the streams flip `ready` once they load. Kept lazy (the dashboard's subscriptions
    // kick off the fetch), so we don't fetch eagerly here.
    if (this.readSaved<RepoMetric[]>(MetricsService.REPO_KEY)) this.ready.set(true);

    // Auto-refresh (keeps the per-record cache; only the base lists refetch). A single long timer is
    // unreliable: browsers throttle or freeze timers in background tabs and the OS pauses them on
    // sleep, so a 10-minute tick can be silently skipped for hours. Instead, check staleness on a
    // short cadence and refetch only when the data is actually older than the interval. That resumes
    // and catches up within one check after the tab wakes, however long it was away. Tab focus and
    // visibility changes trigger the same check immediately for a snappier return.
    const maybeRefresh = () => {
      const last = this.lastUpdated();
      const now = this.now().getTime();
      // Rate-limited recently: don't add a full reload to a busy server; try again after a cooldown.
      if (this.gate.lastLimitedAt() && now - this.gate.lastLimitedAt() < AUTO_REFRESH_COOLDOWN_MS) return;
      // A load is already running (for example the background update after a reload); let it finish.
      if (this.fetching() > 0) return;
      if (last && now - last.getTime() >= this.REFRESH_MS) {
        this.refresh$.next('soft');
      }
    };
    timer(this.STALE_CHECK_MS, this.STALE_CHECK_MS).subscribe(maybeRefresh);

    if (typeof document !== 'undefined') {
      const onVisible = () => {
        if (document.visibilityState === 'visible') maybeRefresh();
      };
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', maybeRefresh);
      inject(DestroyRef).onDestroy(() => {
        document.removeEventListener('visibilitychange', onVisible);
        window.removeEventListener('focus', maybeRefresh);
      });
    }
  }

  /** Record how the monthly totals loaded; with data in hand the dashboard can show. */
  private markRepoLoaded(ok: boolean): void {
    this.baseLoaded.repo = ok ? 'ok' : 'failed';
    this.updateReady();
  }

  /** Record that the dataset list settled (loaded or failed). */
  private markDatasetsLoaded(): void {
    this.baseLoaded.dataset = true;
    this.updateReady();
  }

  /**
   * Reveal once the monthly totals are in: the KPI tiles and monthly charts need only that one
   * request. If it failed, wait for the dataset list too, so the page shows either some data or the
   * whole-page error, never a dashboard of error cards that is about to be replaced.
   */
  private updateReady(): void {
    const { repo, dataset } = this.baseLoaded;
    if (repo === 'ok' || (repo === 'failed' && dataset)) this.ready.set(true);
  }

  /** Full metadata for one dataset, cached per ediid (in memory + localStorage) and shared. Null if unavailable. */
  record(ediid: string): Observable<RecordResult | null> {
    return this.lookupRecord(ediid).pipe(map((l) => l.record));
  }

  /** Like {@link record}, but says whether the lookup failed, as opposed to there being no record. */
  lookupRecord(ediid: string): Observable<RecordLookup> {
    const existing = this.recordCache.get(ediid);
    if (existing) return existing;

    // Reuse a value persisted from a previous page load - no network call.
    const persisted = this.persistedRecords.get(ediid);
    if (persisted) {
      const obs = of<RecordLookup>({ record: persisted, failed: false });
      this.recordCache.set(ediid, obs);
      return obs;
    }

    const fetched = this.http.get<RecordsResponse>(`${this.recordsUrl}/${ediid}`).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      map((r): RecordLookup => ({ record: r?.ResultData?.[0] ?? null, failed: false })),
      tap(({ record }) => {
        if (record) this.rememberRecord(ediid, record);
      }),
      catchError(() => {
        // Forget the failure so the next request tries again (a busy server recovers in seconds).
        this.recordCache.delete(ediid);
        return of<RecordLookup>({ record: null, failed: true });
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.recordCache.set(ediid, fetched);
    return fetched;
  }

  /**
   * Titles for a short list of datasets (a card's top 5 or 10), looked up through {@link record}.
   * - A dataset with no record at all is dropped, as before (withdrawn ids, usage-log junk).
   * - A lookup that FAILED (server busy or down) keeps the row: the title comes from the catalog
   *   if it has loaded, otherwise the ediid stands in and the row counts toward `missing`, so the
   *   card can say why instead of looking empty. {@link titlesRetry$} says when to try again.
   */
  withTitles<T extends DataSetMetric>(rows: T[]): Observable<TitledRows<T>> {
    if (!rows.length) return of({ items: [], missing: 0 });
    return forkJoin(rows.map((row) => this.lookupRecord(row.ediid).pipe(map((lookup) => ({ row, lookup }))))).pipe(
      map((results) => {
        let missing = 0;
        const items: Array<T & { title: string }> = [];
        for (const { row, lookup } of results) {
          if (lookup.record?.title) {
            items.push({ ...row, title: lookup.record.title });
          } else if (lookup.failed) {
            const fromCatalog = this.catalogTitle(row.ediid);
            if (!fromCatalog) missing++;
            items.push({ ...row, title: fromCatalog ?? row.ediid });
          }
        }
        return { items, missing };
      }),
    );
  }

  /**
   * When a card with missing titles should look them up again: the server recovered from rate
   * limiting, or the catalog (the fallback source of titles) arrived.
   */
  readonly titlesRetry$: Observable<void> = merge(
    this.recovered$,
    this.catalogRecords$.pipe(map(() => undefined)),
  );

  /** The dataset's title from the catalog, if the catalog has loaded and lists it. */
  catalogTitle(ediid: string): string | undefined {
    return this.catalogTitles.get(ediid);
  }

  private rememberCatalogTitles(rows: RecordResult[]): void {
    const titles = new Map<string, string>();
    for (const r of rows) {
      if (!r.title) continue;
      if (r.ediid) titles.set(r.ediid, r.title);
      if (r['@id']) titles.set(r['@id'], r.title);
    }
    this.catalogTitles = titles;
  }

  /**
   * Whether a DOI is registered in DataCite (i.e. the badge web component will render it). Cached per
   * bare DOI. A definitive 404 -> false (DataCite doesn't know it); any other failure (network /
   * timeout / 5xx) is inconclusive, so we return true and let the badge try, rather than hide a
   * dataset because of a transient DataCite hiccup.
   */
  doiResolves(doi: string): Observable<boolean> {
    if (!doi) return of(false);
    const cached = this.doiCache.get(doi);
    if (cached) return cached;

    const check = this.http.get(`${this.dataciteApi}/${doi}`, { observe: 'response' }).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      map(() => true),
      catchError((err: unknown) => of(!(err instanceof HttpErrorResponse && err.status === 404))),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.doiCache.set(doi, check);
    return check;
  }

  /**
   * Search the full record catalog by phrase (matches titles, keywords, domains). The underlying
   * records are large, so we keep only the few fields the lookup UI needs and cap the result count.
   * Returns an empty list on error or timeout.
   */
  searchRecords(phrase: string): Observable<DatasetSearchResult[]> {
    const url = `${this.recordsUrl}?searchphrase=${encodeURIComponent(phrase)}`;
    return this.http.get<RecordsResponse>(url).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      map((r) =>
        (r?.ResultData ?? [])
          .filter((rec) => !!rec.ediid)
          .map((rec): DatasetSearchResult => {
            const tags = (rec.topic ?? []).map((t) => t.tag);
            const source = tags.some(Boolean) ? tags : (rec.theme ?? []);
            return {
              ediid: rec.ediid as string,
              title: rec.title || (rec.ediid as string),
              doi: rec.doi?.replace(/^doi:/, ''),
              domains: Array.from(new Set(source.map((s) => (s ?? '').trim()).filter(Boolean))),
            };
          }),
      ),
      catchError(() => of<DatasetSearchResult[]>([])),
    );
  }

  /** Force an immediate hard refresh of everything (drops every cache, in memory and storage). */
  refresh(): void {
    this.refreshing.set(true);
    // Show the full loading screen again until the base data has re-loaded.
    this.ready.set(false);
    this.baseLoaded = { repo: 'pending', dataset: false };
    this.recordCache.clear();
    this.doiCache.clear();
    this.persistedRecords.clear();
    clearTimeout(this.recordsFlushHandle);
    this.recordsFlushHandle = undefined;
    this.recordsDirty = false;
    this.clearStore(localStorage, MetricsService.RECORDS_KEY);
    this.clearStore(localStorage, MetricsService.COLLECTIONS_KEY);
    this.clearStore(localStorage, MetricsService.LIST_KEY);
    this.clearStore(localStorage, MetricsService.REPO_KEY);
    this.loadStartedAt.set(Date.now());
    this.refresh$.next('hard');
  }

  // ---------------------------------------------------------------------------
  // Base-data loaders (persisted-cache aware)
  // ---------------------------------------------------------------------------

  /**
   * Shared shape of the base-list loaders. A passive load (first load, reload) shows a saved copy
   * straight away when there is one, and also fetches a new one if the saved copy is older than
   * REFRESH_MS. `fetch(background)` gets true when data is already on screen: a failure then keeps
   * that data quietly instead of emitting it again.
   */
  private loadBase<T>(
    kind: RefreshKind,
    key: string,
    onSaved: (saved: Saved<T>) => void,
    fetch: (background: boolean) => Observable<T>,
  ): Observable<T> {
    const saved = kind === 'passive' ? this.readSaved<T>(key) : null;
    if (!saved) return this.track(fetch(kind === 'soft'));
    onSaved(saved);
    if (this.now().getTime() - saved.savedAt < this.REFRESH_MS) return of(saved.data);
    return concat(of(saved.data), this.track(fetch(true)));
  }

  private loadRepoMetrics(kind: RefreshKind): Observable<RepoMetric[]> {
    return this.loadBase<RepoMetric[]>(
      kind,
      MetricsService.REPO_KEY,
      (saved) => {
        this.repoError.set(false);
        this.lastUpdated.set(new Date(saved.savedAt));
        this.markRepoLoaded(true);
      },
      (background) => this.fetchRepoMetrics(background),
    );
  }

  private fetchRepoMetrics(background: boolean): Observable<RepoMetric[]> {
    return defer(() => {
      this.loadStartedAt.set(Date.now());
      return this.http.get<RepoMetricsResponse>(this.repoUrl);
    }).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      retryTransient(),
      map((r) => r?.RepoMetrics ?? []),
      tap((rows) => {
        this.repoError.set(false);
        this.lastUpdated.set(this.now());
        this.markRepoLoaded(true);
        if (rows.length) this.writeStore(localStorage, MetricsService.REPO_KEY, rows);
      }),
      catchError(() => {
        // Failed: keep the last good data rather than wiping every chart to an error state.
        const prev = this.readStore<RepoMetric[]>(localStorage, MetricsService.REPO_KEY, Infinity);
        if (prev && prev.data.length) {
          this.repoError.set(false);
          this.markRepoLoaded(true);
          return background ? EMPTY : of(prev.data);
        }
        this.repoError.set(true);
        this.markRepoLoaded(false); // reveal once the dataset list settles too (data or an error page)
        return of<RepoMetric[]>([]);
      }),
    );
  }

  private loadDatasets(kind: RefreshKind): Observable<DataSetMetric[]> {
    return this.loadBase<DataSetMetric[]>(
      kind,
      MetricsService.LIST_KEY,
      (saved) => {
        this.datasetError.set(false);
        this.datasetIncomplete.set(false);
        this.lastUpdated.set(new Date(saved.savedAt));
        this.markDatasetsLoaded();
      },
      (background) => this.fetchDatasets(background),
    );
  }

  private fetchDatasets(background: boolean): Observable<DataSetMetric[]> {
    return this.fetchAllDatasets().pipe(
      mergeMap(({ rows, complete }) => {
        this.markDatasetsLoaded();
        if (complete && rows.length) {
          this.lastUpdated.set(this.now());
          this.writeStore(localStorage, MetricsService.LIST_KEY, rows);
          this.datasetIncomplete.set(false);
          this.datasetError.set(false);
          return of(rows);
        }
        // Incomplete/failed fetch: prefer the last good saved list over a partial one, and don't
        // save the partial. Keeps the UI stable instead of dropping or erroring on a bad refresh.
        const prev = this.readStore<DataSetMetric[]>(localStorage, MetricsService.LIST_KEY, Infinity);
        if (prev && prev.data.length && prev.data.length >= rows.length) {
          this.datasetIncomplete.set(false);
          this.datasetError.set(false);
          return background ? EMPTY : of(prev.data);
        }
        this.datasetIncomplete.set(rows.length > 0);
        this.datasetError.set(rows.length === 0); // error only when there is genuinely no data
        return of(rows);
      }),
    );
  }

  /**
   * Collection membership - reused from localStorage on any non-hard load (it's static, curated data),
   * refetched from the catalog on a hard refresh. Never blocks the dashboard: on failure it degrades
   * to an empty list (the card shows its empty state).
   */
  private loadCollections(kind: RefreshKind): Observable<CollectionMembership[]> {
    if (kind !== 'hard') {
      const cached = this.readStore<CollectionMembership[]>(
        localStorage,
        MetricsService.COLLECTIONS_KEY,
        this.RECORD_TTL_MS,
      );
      if (cached) return of(cached.data);
    }
    return this.fetchCollections().pipe(
      tap((cols) => {
        if (cols.length) this.writeStore(localStorage, MetricsService.COLLECTIONS_KEY, cols);
      }),
    );
  }

  /**
   * Discover collections by `@type=nrda:ScienceTheme`, then fetch each one's members by
   * `isPartOf.@id`. Querying the ScienceThemes (rather than reverse-indexing `isPartOf` while paging
   * the catalog) means a newly-added collection appears automatically. Collections are few (~3) and
   * small, so this is a handful of cheap calls, throttled and cached.
   */
  private fetchCollections(): Observable<CollectionMembership[]> {
    const url =
      `${this.recordsUrl}?@type=${encodeURIComponent(MetricsService.COLLECTION_TYPE)}` +
      `&include=title,ediid,@id&size=50`;
    return this.http.get<CatalogQueryResponse>(url).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      map((r) =>
        (r?.ResultData ?? [])
          // Normalize titles: the catalog is inconsistent (some end in "Collection", some don't),
          // so strip any trailing "Collection" and re-append it for a uniform "... Collection" label.
          .map((rec) => ({
            id: rec['@id'] || rec.ediid || '',
            title: `${(rec.title ?? '').trim().replace(/\s+collection\s*$/i, '')} Collection`.trim(),
          }))
          .filter((c) => c.id),
      ),
      switchMap((defs) =>
        defs.length
          ? from(defs).pipe(
              mergeMap(
                (def) =>
                  this.fetchCollectionMembers(def.id).pipe(
                    map((members): CollectionMembership => ({ ...def, members })),
                  ),
                3, // throttle: at most 3 member queries in flight
              ),
              toArray(),
            )
          : of<CollectionMembership[]>([]),
      ),
      // Failed: fall back to the last cached membership, however old, rather than none at all.
      catchError(() =>
        of(this.readStore<CollectionMembership[]>(localStorage, MetricsService.COLLECTIONS_KEY, Infinity)?.data ?? []),
      ),
    );
  }

  /** Member ediids of one collection (datasets whose `isPartOf` names this collection's @id). */
  private fetchCollectionMembers(id: string): Observable<string[]> {
    const url =
      `${this.recordsUrl}?isPartOf.@id=${encodeURIComponent(id)}` +
      `&include=ediid&size=${MetricsService.MAX_COLLECTION_MEMBERS}`;
    // No catchError here: a failed member query must fail the whole collections fetch, or the
    // collection would be cached for a day with no members.
    return this.http.get<CatalogQueryResponse>(url).pipe(
      timeout(this.REQUEST_TIMEOUT_MS),
      retryTransient(),
      map((r) => (r?.ResultData ?? []).map((rec) => rec.ediid ?? '').filter(Boolean)),
    );
  }

  // ---------------------------------------------------------------------------
  // Dataset list source - the ONE place to change when the server sort is fixed.
  // ---------------------------------------------------------------------------

  /**
   * Fetch the entire dataset list by paginating every page and concatenating.
   *
   * WHY: the RMM server's sort params don't work (verified - `docs/oar-rmm-metrics-sort-bug.md`),
   * so the only way to rank datasets correctly (by downloads AND by recency) is to pull all of them
   * and sort on the client. Page 1 reveals the total count; the rest are fetched in parallel
   * (throttled) and de-duplicated by ediid.
   *
   * ➡️ WHEN THE SERVER IS FIXED (honors a sort param + has indexes), replace this whole method body
   * with a single bounded request, e.g.:
   *     return this.fetchDatasetPage(1, { 'sort.desc': 'record_download' }).pipe(map((p) => p.rows));
   * and delete `pageRange` / `dedupeByEdiid`. The `datasetMetrics$` contract is unchanged, so no
   * widget needs to change.
   */
  private fetchAllDatasets(): Observable<{ rows: DataSetMetric[]; complete: boolean }> {
    return this.fetchDatasetPage(1).pipe(
      retryTransient(),
      switchMap(({ rows: firstRows, total }) => {
        const pageCount = Math.min(Math.ceil((total || 0) / this.PAGE_SIZE) || 1, this.MAX_PAGES);
        if (pageCount <= 1) return of({ rows: this.cleanDatasets(firstRows), complete: true });

        // Pages 2..pageCount, throttled. Retry a failing page a few times; only if it still fails is
        // it recorded as null (missing) so the caller knows the load is incomplete.
        return from(this.pageRange(2, pageCount)).pipe(
          mergeMap(
            (page) =>
              this.fetchDatasetPage(page).pipe(
                retryTransient(),
                map((p) => p.rows as DataSetMetric[] | null),
                catchError(() => of<DataSetMetric[] | null>(null)),
              ),
            this.PAGE_CONCURRENCY,
          ),
          toArray(),
          map((pages) => {
            const complete = pages.every((p) => p !== null);
            const rest = pages.flatMap((p) => p ?? []);
            return { rows: this.cleanDatasets([...firstRows, ...rest]), complete };
          }),
        );
      }),
      // Only reached if page 1 itself keeps failing (per-page failures are handled above). The error
      // flag is set by loadDatasets based on the final result (after the last-good fallback).
      catchError(() => of({ rows: [] as DataSetMetric[], complete: false })),
      // The full-list refetch is the slowest base call; treat its completion as "refresh done".
      finalize(() => this.refreshing.set(false)),
    );
  }

  /** One page of the dataset list; also returns the server's total count. */
  private fetchDatasetPage(
    page: number,
    extraParams: Record<string, string | number> = {},
  ): Observable<{ rows: DataSetMetric[]; total: number }> {
    return this.http
      .get<DataSetMetricsResponse>(this.usageUrl, { params: { size: this.PAGE_SIZE, page, ...extraParams } })
      .pipe(
        timeout(this.REQUEST_TIMEOUT_MS),
        map((r) => ({ rows: r?.DataSetMetrics ?? [], total: r?.DataSetMetricsCount ?? 0 })),
      );
  }

  private pageRange(start: number, end: number): number[] {
    const pages: number[] = [];
    for (let p = start; p <= end; p++) pages.push(p);
    return pages;
  }

  /**
   * Bulk-load the catalog's domain fields (ediid, topic, theme), paginated. Uses the saved copy like
   * the other base lists. A failed page degrades to empty rather than failing the whole set; a page-1
   * failure flags catalogError so the cards can show a graceful message.
   */
  private loadCatalogRecords(kind: RefreshKind): Observable<RecordResult[]> {
    return this.loadBase<RecordResult[]>(
      kind,
      MetricsService.CATALOG_KEY,
      () => {
        this.catalogError.set(false);
        this.catalogIncomplete.set(false);
      },
      // The catalog only refines a few cards, while most cards need the dataset list, so let the
      // dataset list go first rather than sharing the request queue with it. (When the list is
      // already on screen this does not wait.)
      (background) => this.datasetMetrics$.pipe(first(), switchMap(() => this.fetchCatalog(background))),
    );
  }

  private fetchCatalog(background: boolean): Observable<RecordResult[]> {
    return this.fetchCatalogPage(1).pipe(
      retryTransient(),
      switchMap(({ rows, total }) => {
        const pageCount = Math.min(Math.ceil((total || 0) / this.PAGE_SIZE) || 1, this.MAX_PAGES);
        if (pageCount <= 1) return of({ rows, complete: true });
        return from(this.pageRange(2, pageCount)).pipe(
          mergeMap(
            (page) =>
              this.fetchCatalogPage(page).pipe(
                retryTransient(),
                map((p) => p.rows as RecordResult[] | null),
                catchError(() => of<RecordResult[] | null>(null)),
              ),
            this.PAGE_CONCURRENCY,
          ),
          toArray(),
          map((pages) => ({
            rows: [rows, ...pages.map((p) => p ?? [])].flat(),
            complete: pages.every((p) => p !== null),
          })),
        );
      }),
      // Page 1 failed: carry on with nothing, so the fallback below decides what to show.
      catchError(() => of({ rows: [] as RecordResult[], complete: false })),
      mergeMap(({ rows, complete }) => {
        if (complete && rows.length) {
          this.writeStore(localStorage, MetricsService.CATALOG_KEY, rows);
          this.catalogIncomplete.set(false);
          this.catalogError.set(false);
          return of(rows);
        }
        // Incomplete: keep the last good saved catalog rather than saving or using a partial one.
        const prev = this.readStore<RecordResult[]>(localStorage, MetricsService.CATALOG_KEY, Infinity);
        if (prev && prev.data.length && prev.data.length >= rows.length) {
          this.catalogIncomplete.set(false);
          this.catalogError.set(false);
          return background ? EMPTY : of(prev.data);
        }
        this.catalogIncomplete.set(rows.length > 0);
        this.catalogError.set(rows.length === 0);
        return of(rows);
      }),
    );
  }

  /** One catalog page trimmed to domain fields; also returns the server's total count. */
  private fetchCatalogPage(page: number): Observable<{ rows: RecordResult[]; total: number }> {
    return this.http
      .get<{ ResultData?: RecordResult[]; ResultCount?: number }>(this.recordsUrl, {
        params: { include: 'ediid,@id,topic,theme,title', size: this.PAGE_SIZE, page },
      })
      .pipe(
        timeout(this.REQUEST_TIMEOUT_MS),
        map((r) => ({ rows: r?.ResultData ?? [], total: r?.ResultCount ?? 0 })),
      );
  }

  /**
   * Normalize and filter the raw usage list to real PDR datasets before it reaches any widget. The
   * usage feed is noisy: many rows are web-server path artifacts (e.g. `_vti_bin`, `_private`,
   * `WebShop`) or per-file download paths with query strings (e.g.
   * `ark:/88434/mds2-2121/data.zip?...`). We reduce each id to its base ediid, drop anything that is
   * not a PDR dataset id (an `ark:/88434/<id>` or a legacy 32-hex EDI id), then dedupe. This keeps
   * "Datasets tracked" and every downstream card honest (counts, most-accessed, science domains).
   */
  private cleanDatasets(rows: DataSetMetric[]): DataSetMetric[] {
    const normalized = rows.map((row) =>
      row.ediid ? { ...row, ediid: this.baseEdiid(row.ediid) } : row,
    );
    return this.dedupeByEdiid(normalized.filter((row) => this.isRealDatasetId(row.ediid)));
  }

  /** Reduce a usage `ediid` to the dataset id: drop any query string and, for arks, any path after the base. */
  private baseEdiid(ediid: string): string {
    const noQuery = ediid.split('?', 1)[0];
    // ark:/88434/<id> -> keep the first four '/'-segments ("ark:", "", "88434", "<id>").
    return noQuery.startsWith('ark:/') ? noQuery.split('/').slice(0, 4).join('/') : noQuery;
  }

  /** True only for a PDR dataset id: an `ark:/88434/<id>` (no sub-path) or a legacy 32+ hex EDI id. */
  private isRealDatasetId(ediid?: string): boolean {
    if (!ediid) return false;
    return /^ark:\/88434\/[^/]+$/.test(ediid) || /^[0-9A-Fa-f]{32,}$/.test(ediid);
  }

  /**
   * Collapse duplicate ediids (the metrics collection has ~260 datasets with duplicate rows, mostly
   * empty `dl=0/t=null` junk, but a handful with *differing* download counts). Keep the most
   * significant row per ediid - highest downloads, ties broken by most recent - so a real dataset is
   * never represented by a `0`-download duplicate.
   */
  /**
   * Re-key usage rows to the record's canonical `ediid` using the catalog's `@id`/`ediid` map, then
   * merge rows that land on the same id (sum counts, widen the date range). With no catalog it falls
   * back to keying by the row's own ediid, i.e. plain dedupe.
   */
  private reconcileUsage(usage: DataSetMetric[], catalog: RecordResult[]): DataSetMetric[] {
    const toCanonical = new Map<string, string>();
    for (const r of catalog) {
      const canon = r.ediid;
      if (!canon) continue;
      toCanonical.set(canon, canon);
      const atId = r['@id'];
      if (atId) toCanonical.set(atId, canon);
    }
    const merged = new Map<string, DataSetMetric>();
    for (const row of usage) {
      if (!row.ediid) continue;
      const key = toCanonical.get(row.ediid) ?? row.ediid;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...row, ediid: key });
      } else {
        existing.record_download = (existing.record_download ?? 0) + (row.record_download ?? 0);
        existing.number_users = (existing.number_users ?? 0) + (row.number_users ?? 0);
        existing.total_size_download = (existing.total_size_download ?? 0) + (row.total_size_download ?? 0);
        existing.success_get = (existing.success_get ?? 0) + (row.success_get ?? 0);
        existing.first_time_logged = this.minStr(existing.first_time_logged, row.first_time_logged);
        existing.last_time_logged = this.maxStr(existing.last_time_logged, row.last_time_logged);
        existing.pdrid = existing.pdrid ?? row.pdrid;
      }
    }
    return [...merged.values()];
  }

  private minStr(a?: string, b?: string): string | undefined {
    if (!a) return b;
    if (!b) return a;
    return a < b ? a : b;
  }
  private maxStr(a?: string, b?: string): string | undefined {
    if (!a) return b;
    if (!b) return a;
    return a > b ? a : b;
  }

  private dedupeByEdiid(rows: DataSetMetric[]): DataSetMetric[] {
    const best = new Map<string, DataSetMetric>();
    const noId: DataSetMetric[] = [];
    for (const row of rows) {
      if (!row.ediid) {
        noId.push(row);
        continue;
      }
      const existing = best.get(row.ediid);
      if (!existing || this.isMoreSignificant(row, existing)) best.set(row.ediid, row);
    }
    return [...best.values(), ...noId];
  }

  private isMoreSignificant(a: DataSetMetric, b: DataSetMetric): boolean {
    const ad = a.record_download ?? 0;
    const bd = b.record_download ?? 0;
    if (ad !== bd) return ad > bd;
    return new Date(a.last_time_logged ?? 0).getTime() > new Date(b.last_time_logged ?? 0).getTime();
  }

  // ---------------------------------------------------------------------------
  // Record persistence (localStorage, write-through, debounced)
  // ---------------------------------------------------------------------------

  private hydratePersistedRecords(): void {
    const cached = this.readStore<Record<string, RecordResult>>(
      localStorage,
      MetricsService.RECORDS_KEY,
      this.RECORD_TTL_MS,
    );
    if (cached?.data) {
      for (const [ediid, rec] of Object.entries(cached.data)) this.persistedRecords.set(ediid, rec);
    }
  }

  private rememberRecord(ediid: string, rec: RecordResult): void {
    this.persistedRecords.set(ediid, rec);
    this.recordsDirty = true;
    // Trailing throttle: flush at most every ~300ms *while records keep arriving* (not a debounce
    // that waits for the burst to end), so a reload mid-load still reuses whatever already resolved.
    if (this.recordsFlushHandle === undefined) {
      this.recordsFlushHandle = setTimeout(() => this.flushRecords(), 300);
    }
  }

  private flushRecords(): void {
    this.recordsFlushHandle = undefined;
    if (!this.recordsDirty) return;
    this.recordsDirty = false;
    const obj: Record<string, RecordResult> = {};
    for (const [k, v] of this.persistedRecords) obj[k] = v;
    this.writeStore(localStorage, MetricsService.RECORDS_KEY, obj);
  }

  // ---------------------------------------------------------------------------
  // Storage helpers (versioned envelope + TTL; all best-effort / quota-safe)
  // ---------------------------------------------------------------------------

  /** A saved base list young enough to show (see SAVED_COPY_MAX_MS), or null. */
  private readSaved<T>(key: string): Saved<T> | null {
    return this.readStore<T>(localStorage, key, SAVED_COPY_MAX_MS);
  }

  /** Counts a base-list fetch in `fetching` while it runs (also when cancelled by a newer load). */
  private track<T>(source: Observable<T>): Observable<T> {
    return defer(() => {
      this.fetching.update((n) => n + 1);
      return source.pipe(finalize(() => this.fetching.update((n) => n - 1)));
    });
  }

  private readStore<T>(storage: Storage, key: string, maxAgeMs: number): Saved<T> | null {
    try {
      const raw = storage.getItem(key);
      if (!raw) return null;
      const env = JSON.parse(raw) as { v?: number; savedAt?: number; data?: T };
      if (env.v !== MetricsService.STORE_VERSION || typeof env.savedAt !== 'number') return null;
      if (this.now().getTime() - env.savedAt > maxAgeMs) return null;
      return { savedAt: env.savedAt, data: env.data as T };
    } catch {
      return null; // unparseable / storage unavailable
    }
  }

  private writeStore(storage: Storage, key: string, data: unknown): void {
    try {
      storage.setItem(key, JSON.stringify({ v: MetricsService.STORE_VERSION, savedAt: this.now().getTime(), data }));
    } catch {
      /* quota exceeded / storage unavailable - caching is best-effort */
    }
  }

  private clearStore(storage: Storage, key: string): void {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
  }

  // `new Date()` is fine in app code (the scripting restriction is for workflow scripts).
  private now(): Date {
    return new Date();
  }
}
