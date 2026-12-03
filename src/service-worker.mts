import psl from 'psl'
import rexCorePlugin, { REXServiceWorkerModule, registerREXModule } from '@bric/rex-core/service-worker'
import {
  type REXConfiguration,
  type REXGetInstallTimestampMessageResponse,
  type REXMessage,
  type REXMessageResponse,
  type REXPersistentEventMessage,
  DateString
} from '@bric/rex-core/types'

/**
 * The entry of one category list that a URL matches. `pattern_type` ranks
 * matches by specificity, and `metadata.category` is the category recorded.
 */
export interface CategoryListMatch {
  pattern_type: string;
  metadata?: { category?: unknown };
}

/**
 * Supplied by the host extension: the entry of the list named `listName` that
 * `url` matches, or null. rex-lists' `matchDomainAgainstList` fits.
 */
export type CategoryLookup = (url: string, listName: string) => Promise<CategoryListMatch | null>

/**
 * Supplied by the host extension: whether the category lists have loaded.
 * Reported as `listsReady` in the module status. rex-lists' `listsLoaded` fits.
 */
export type ListsLoadedCheck = () => Promise<boolean>

/**
 * One entry of the generated top domains list, in the form rex-lists stores.
 */
export interface TopDomainEntry {
  list_name: string;
  pattern: string;
  pattern_type: 'domain';
  source: 'generated';
  metadata: {
    visit_count: number;
    generated_at: number;
  };
}

/**
 * Supplied by the host extension: replaces the generated entries of the list
 * named `listName` with `entries`.
 */
export type TopDomainsWriter = (listName: string, entries: TopDomainEntry[]) => Promise<void>

function isIpAddress(hostname: string): boolean {
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
  const isIpv6 = hostname.startsWith('[')

  return isIpv4 || isIpv6
}

/**
 * The registered domain of a URL, the host itself when the host has no
 * registered domain, or '' when the URL cannot be parsed.
 */
function registeredDomainOf(url: string): string {
  let hostname: string

  try {
    hostname = new URL(url).hostname
  } catch {
    return ''
  }

  if (isIpAddress(hostname)) {
    return hostname
  }

  const parsed = psl.parse(hostname)

  if (parsed.error !== undefined) {
    return hostname
  }

  const domain = (parsed as psl.ParsedDomain).domain

  if (domain === null || domain === undefined) {
    return hostname
  }

  return domain
}

/**
 * The payload of a rex-history-visit record. Times are milliseconds since the
 * epoch. The visit time is also the record's `when`.
 */
interface HistoryVisitPayload {
  [key: string]: unknown;
  url: string;
  recorded_url: string;
  domain: string;
  title: string;
  visit_time: number;
  transition_type?: string;
  is_local?: boolean;
  categories: string[];
  visit_id?: string;
  referring_visit_id?: string;
  history_item_id?: string;
  last_visit_time?: number;
  visit_count?: number;
  typed_count?: number;
}

export interface REXHistoryStatusMessageResponse extends REXMessageResponse {
  messageType: 'getHistoryStatus',
  status: HistoryStatus
}

export interface REXHistoryOldestAgeMessageResponse extends REXMessageResponse {
  messageType: 'getOldestHistoryAge',
  ageSeconds: number | null
}

const MODULE_NAME = 'rex-history'

function persistEvent(name: string, payload: Record<string, unknown>, whenMs: number = Date.now()): void {
  const message: REXPersistentEventMessage = {
    messageType: 'persistEvent',
    name,
    source: MODULE_NAME,
    when: new DateString(new Date(whenMs)),
    payload
  }

  rexCorePlugin.handleMessage(message, null, () => {})
}

function successResponse(messageType: string): REXMessageResponse {
  return { messageType, handler: MODULE_NAME, outcome: 'success' }
}

function errorResponse(messageType: string, error: unknown): REXMessageResponse {
  const message = error instanceof Error ? error.message : String(error)

  return { messageType, handler: MODULE_NAME, outcome: 'error', error: { message } }
}

export interface HistoryConfig {
  collect_after_install?: boolean;
  collection_interval_minutes: number;
  lookback_days: number;
  category_lists: string[];
  generate_top_domains: boolean;
  top_domains_count: number;
  top_domains_list_name: string;
  /**
   * Per-request page size (chrome.history.search maxResults) within a single
   * time window. Not a collection cap: the walk steps through fixed time
   * windows, and a window that returns a full page is split toward a 1-minute
   * floor so every record is still collected. Default 1000 when unset.
   */
  collection_page_size?: number;
  /**
   * Width of each forward collection window, in hours. The walk steps the
   * cursor through [cursor, cursor+window) windows from the seed time toward
   * now. Smaller windows mean more iterations but less work per window.
   * Default 1 when unset.
   */
  collection_window_hours?: number;
  /**
   * Wall-clock budget (ms) for how long one alarm wake spends walking windows
   * before yielding to the next alarm (MV3 worker-lifetime guard), checked
   * between windows and between sub-windows of a split window. The cursor is
   * persisted after every closed sub-window, so the next wake resumes cleanly.
   * Default 20000 when unset. 0 means "one sub-window unit per wake" (used in
   * tests and as a hard floor — at least one leaf always runs).
   */
  collection_walk_budget_ms?: number;
  /**
   * Consecutive worker wakes allowed to start at the same cursor before the
   * walk concludes the window cannot be finished, skips it, and emits a
   * rex-history-walk-stuck diagnostic. Default 5 when unset.
   */
  collection_max_window_attempts?: number;
  /**
   * Ceiling on how many visits one walk may hold in its per-URL visit cache.
   * Past it, further URLs are fetched per window as before, trading the walk's
   * speed for a bound on worker memory. Default 500000 when unset.
   */
  collection_visit_cache_max_visits?: number;
  /**
   * Profile-wide visit count above which a URL's visits are not enumerated.
   * Such a URL emits one rex-history-visit-aggregate per window it appears in
   * instead of one rex-history-visit per visit.
   *
   * Unset (the default) means no ceiling and no aggregation, so collection is
   * unchanged until a study sets it. Choosing a value is a research decision:
   * it is a series break, it fires for some participants and not others, and it
   * cannot be undone after the fact because the individual visits are never
   * transmitted. `visit_count` on existing rex-history-visit records is the same
   * profile-wide count, so past exports can be used to pick the value.
   */
  max_visits_per_url?: number;
  /**
   * Report URLs over `max_visits_per_url` without acting on them. Collection is
   * exactly as it would be with no ceiling set, plus one
   * rex-history-visit-ceiling-exceeded diagnostic per window per URL, so a study
   * can find out which participants a candidate value would affect before it
   * changes any data.
   *
   * Defaults to false: setting a ceiling states an intent to limit, and a
   * ceiling that silently did nothing would be the more surprising default.
   */
  max_visits_per_url_warn_only?: boolean;

  // Flag to enable recording all URLs, including chrome:// URLs. Off by default.
  record_all_urls?:boolean
}

const COLLECTION_CUTOFF_KEY = 'rexHistoryCollectionCutoff'
const DEFAULT_COLLECTION_PAGE_SIZE = 1000
const DEFAULT_LOOKBACK_DAYS = 90
const DEFAULT_COLLECTION_WINDOW_HOURS = 1
const DEFAULT_WALK_BUDGET_MS = 20000
// Recursion floor for splitting an over-full window. A window <= this width
// that still overflows the page is collected best-effort (overflow escape
// hatch) rather than split further — the walk must never wedge on one hot hour.
const MIN_WINDOW_MS = 60000
const DEFAULT_MAX_WINDOW_ATTEMPTS = 5
const WALK_ATTEMPT_KEY = 'webmunkHistoryWalkAttempt'
const DEFAULT_VISIT_CACHE_MAX_VISITS = 500000

interface WindowWalkResult {
  collectedCount: number;
  /**
   * Everything in [windowStart, advancedTo) is fully collected and safe to
   * persist as the cursor. advancedTo < windowEnd means the deadline was hit
   * partway through the window.
   */
  advancedTo: number;
}
// Durable marker written immediately BEFORE the uncapped overflow fetch+process,
// cleared immediately after it succeeds. If a pathological minute (e.g. tens of
// thousands of same-timestamp dumped visits) makes that uncapped batch exceed
// the MV3 ~5-min worker kill, the worker dies mid-batch and this marker survives.
// On the next worker start loadStatus() finds it, knows the previous attempt at
// that window crashed (because a clean run would have cleared it), emits a
// server-visible rex-history-overflow-stuck event (which now transmits — a fresh
// worker has no crash pending), and skips the poison window so the walk escapes
// instead of re-crashing on it forever.
const OVERFLOW_MARKER_KEY = 'webmunkHistoryOverflowMarker'

export interface HistoryStatus {
  lastCollectionTime?: number;
  itemsCollected: number;
  isCollecting: boolean;
  listsReady?: boolean;
  configSource?: 'server' | 'none';
  effectiveConfig?: HistoryConfig;
}

/**
 * History collection module - collects browser history with filtering and categorization
 */
class HistoryServiceWorkerModule extends REXServiceWorkerModule {
  config: HistoryConfig | null = null
  status: HistoryStatus = {
    itemsCollected: 0,
    isCollecting: false
  }

  /**
   * Guards against concurrent loadConfiguration() calls by coalescing
   * overlapping calls into a single promise.
   */
  private loadConfigurationPromise: Promise<void> | null = null

  /**
   * A walk's visit lists, keyed by URL.
   *
   * chrome.history.getVisits takes no time range, so it returns every visit a
   * URL has ever had no matter which window asked. The windowed walk sees the
   * same URL once per window it has a visit in, and a URL that is revisited
   * continuously appears in all of them: a self-refreshing dashboard cost one
   * full fetch of hundreds of thousands of visits per window, at 1.3-1.5s each, which consumed
   * the whole wall-clock budget before any window closed.
   *
   * The list a window needs is the same list every other window in the walk
   * needs, so it is fetched once and held for the walk. In memory rather than
   * in storage: a killed worker rebuilds it from Chrome, where the persisted
   * form would have to be reconciled against visits recorded while it was gone.
   */
  private visitCache: Map<string, chrome.history.VisitItem[]> | null = null
  private visitCacheSize = 0

  private recordAllUrls:boolean = false

  private categoryLookup: CategoryLookup | null = null
  private listsLoadedCheck: ListsLoadedCheck | null = null
  private missingCategoryLookupWarned = false

  private topDomainsWriter: TopDomainsWriter | null = null
  private missingTopDomainsWriterWarned = false

  constructor() {
    super()
  }

  moduleName(): string {
    return 'HistoryServiceWorkerModule'
  }

  /**
   * Check if user identifier has been set.
   * History collection should not start until an identifier exists.
   */
  async hasIdentifier(): Promise<boolean> {
    try {
      const result = await chrome.storage.local.get('rexIdentifier')
      const identifier = (result.rexIdentifier as string | undefined)?.toString().trim()
      return Boolean(identifier)
    } catch (error) {
      console.error('[rex-history] Failed to check identifier:', error)
      return false
    }
  }

  async setup() {
    console.log('[rex-history/service-worker] Setting up history collection module')

    // React to configuration updates (e.g., after identifier is set and remote config is fetched).
    // This ensures periodic collection turns on once history config becomes available AND identifier is set.
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return
      if (changes.REXConfiguration || changes.rexIdentifier) {
        this.loadConfigOnly()
          .then(async () => {
            const hasIdentifier = await this.hasIdentifier()
            if (this.config && hasIdentifier) {
              await this.setupAlarm()
              console.log('[rex-history] Configuration and identifier available, alarm set up')
            } else if (this.config && !hasIdentifier) {
              console.log('[rex-history] Configuration available but no identifier - waiting for identifier before starting collection')
            }
          })
          .catch((err) => {
            console.error('[rex-history] Failed to react to configuration change:', err)
          })
      }
    })

    // Load status from storage before configuration so that the persisted
    // status is available before the alarm can fire.
    await this.loadStatus()

    // Load configuration. loadConfigurationImpl reports in listsReady whether
    // the category lists have been loaded.
    await this.loadConfiguration()

    // Set up periodic collection alarm ONLY if identifier exists
    const hasIdentifier = await this.hasIdentifier()
    if (this.config && hasIdentifier) {
      await this.setupAlarm()
      console.log(`[rex-history] Alarm set for every ${this.config.collection_interval_minutes} minutes`)
    } else if (this.config && !hasIdentifier) {
      console.log('[rex-history] Configuration loaded but no identifier set - collection will start once identifier is provided')
    }

    // Set up alarm listener
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === 'rex-history-collection') {
        // Periodic alarm → gentle (budget-limited) walk.
        console.log('[rex-history] Periodic collection triggered')
        this.collectHistory(false).catch((error) => {
          console.error('[rex-history] Collection error:', error)
        })
      } else if (alarm.name === 'rex-history-collection-eager') {
        // Self-scheduled continuation of an eager backfill (see runCollectionCycle).
        console.log('[rex-history] Eager backfill continuation triggered')
        this.collectHistory(true).catch((error) => {
          console.error('[rex-history] Collection error:', error)
        })
      }
    })
  }

  async loadConfiguration() {
    if (this.loadConfigurationPromise) {
      return this.loadConfigurationPromise
    }
    this.loadConfigurationPromise = this.loadConfigurationImpl()
    try {
      await this.loadConfigurationPromise
    } finally {
      this.loadConfigurationPromise = null
    }
  }

  /**
   * Reload history config from rex-core without going through the
   * loadConfiguration() guard.
   */
  private async loadConfigOnly() {
    await this.loadConfigurationImpl()
  }

  private async loadConfigurationImpl() {
    try {
      // Always fetch through rex-core, which owns configuration loading/storage.
      const configuration = await rexCorePlugin.fetchConfiguration() as REXConfiguration | undefined
      const configurationRecord = configuration as unknown as Record<string, unknown> | undefined
      const historyConfig = configurationRecord?.['history'] as HistoryConfig | undefined

      if (historyConfig && (historyConfig as unknown as Record<string, unknown>)['enabled'] !== false) {
        this.config = historyConfig
        this.status.configSource = 'server'
        this.status.effectiveConfig = historyConfig
        await this.saveStatus()

        console.log('[rex-history] Configuration loaded from rex-core:', historyConfig)
      } else {
        this.config = null
        this.status.configSource = 'none'
        delete this.status.effectiveConfig
        await this.saveStatus()
        console.warn('[rex-history] No history configuration found in rex-core configuration')
      }

      const recordAllUrls = this.config?.record_all_urls

      if (recordAllUrls === true) {
        this.recordAllUrls = true
      } else {
        this.recordAllUrls = false
      }

      await this.refreshListsReady()

      await this.saveStatus()

    } catch (error) {
      console.error('[rex-history] Failed to load configuration:', error)
    }
  }

  private async refreshListsReady(): Promise<void> {
    const categoryLists = this.config?.category_lists
    const hasCategoryLists = categoryLists !== undefined && categoryLists.length > 0

    if (hasCategoryLists === false) {
      this.status.listsReady = true
    } else if (this.categoryLookup === null) {
      this.status.listsReady = false
    } else if (this.listsLoadedCheck === null) {
      this.status.listsReady = true
    } else {
      this.status.listsReady = await this.listsLoadedCheck()
    }
  }

  setCategoryLookup(lookup: CategoryLookup, listsLoaded?: ListsLoadedCheck): void {
    this.categoryLookup = lookup
    this.listsLoadedCheck = listsLoaded ?? null
  }

  setTopDomainsWriter(writer: TopDomainsWriter): void {
    this.topDomainsWriter = writer
  }

  async setupAlarm() {
    if (!this.config) return

    // Clear any existing alarm
    await chrome.alarms.clear('rex-history-collection')

    // Create new alarm
    await chrome.alarms.create('rex-history-collection', {
      periodInMinutes: this.config.collection_interval_minutes,
      delayInMinutes: this.config.collection_interval_minutes
    })
  }

  async loadStatus() {
    try {
      const result = await chrome.storage.local.get('webmunkHistoryStatus')
      if (result.webmunkHistoryStatus) {
        this.status = result.webmunkHistoryStatus as HistoryStatus
      }
    } catch (error) {
      console.error('[rex-history] Failed to load status:', error)
    }
    // isCollecting is in-memory concurrency state for a single worker lifetime,
    // not durable status. A fresh worker must always start collectable. Forcing
    // it false here self-heals participants whose previous worker was suspended
    // mid-cycle and stranded a `true` in storage (it would otherwise wedge every
    // future collection via the guard in collectHistory).
    this.status.isCollecting = false

    await this.recoverFromOverflowCrash()
  }

  /**
   * Self-heal a worker that was killed mid-overflow. A stranded OVERFLOW_MARKER_KEY
   * means the previous worker started an uncapped fetch+process for a pathological
   * minute and never finished (a clean run clears the marker). Left alone, the next
   * cycle re-reads the same cursor, hits the same poison window, and re-crashes —
   * a new flavor of the infinite resend loop. So here, on a fresh worker with no
   * crash pending, we emit a server-visible diagnostic (which now actually
   * transmits) and advance the cursor past the poison window so the walk escapes.
   * Skipping that one minute loses only the pathological cluster; the alternative
   * is never completing at all.
   */
  private async recoverFromOverflowCrash(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get(OVERFLOW_MARKER_KEY)
      const marker = stored[OVERFLOW_MARKER_KEY] as
        | { windowStart: number; windowEnd: number; itemCount: number; attemptedAt: number }
        | undefined
      if (!marker) {
        return
      }
      console.error('[rex-history] Overflow crash detected — previous worker died processing the window', new Date(marker.windowStart).toISOString(), '..', new Date(marker.windowEnd).toISOString(), `(${marker.itemCount} items). Skipping it.`)
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-overflow-stuck',
        event_details: {
          window_start: marker.windowStart,
          window_end: marker.windowEnd,
          item_count: marker.itemCount,
          attempted_at: marker.attemptedAt,
          date: Date.now()
        }
      })
      // Advance the cursor past the poison window so the resumed walk skips it,
      // but only forward — never rewind a cursor that has already moved on.
      const current = await this.getLastFetchTime()
      if (current < marker.windowEnd) {
        await this.setLastFetchTime(marker.windowEnd)
      }
      await chrome.storage.local.remove(OVERFLOW_MARKER_KEY)
    } catch (error) {
      console.error('[rex-history] Failed to recover from overflow crash:', error)
    }
  }

  async saveStatus() {
    try {
      await chrome.storage.local.set({
        webmunkHistoryStatus: this.status
      })
    } catch (error) {
      console.error('[rex-history] Failed to save status:', error)
    }
  }

  /**
   * Installation timestamp from rex-core, via its getInstallTimestamp message
   * (rex-core owns this, so do not read its storage key directly).
   * Returns null when rex-core hasn't recorded it yet.
   */
  private getInstallTime(): Promise<number | null> {
    const message: REXMessage = { messageType: 'getInstallTimestamp' }

    return new Promise((resolve) => {
      rexCorePlugin.handleMessage(message, null, (responses: REXMessageResponse[]) => {
        const reply = responses.find((response) => response.messageType === 'getInstallTimestamp' && response.outcome === 'success')
        const installed = (reply as REXGetInstallTimestampMessageResponse | undefined)?.installed

        resolve(typeof installed === 'number' ? installed : null)
      })
    })
  }

  /**
   * Where collection stops when `collect_after_install` is false: the install
   * time from rex-core, or, without one, the first collection's time, stored
   * once so it never moves forward. A stored cutoff wins over an install time
   * rex-core records later, since rex-core records one on update as well.
   */
  private async readOrStoreCollectionCutoff(): Promise<number> {
    try {
      const stored = await chrome.storage.local.get(COLLECTION_CUTOFF_KEY)
      if (typeof stored[COLLECTION_CUTOFF_KEY] === 'number') {
        return stored[COLLECTION_CUTOFF_KEY] as number
      }

      const installTime = await this.getInstallTime()
      if (installTime !== null) {
        return installTime
      }

      const cutoff = Date.now()
      await chrome.storage.local.set({ [COLLECTION_CUTOFF_KEY]: cutoff })
      return cutoff
    } catch (error) {
      console.error('[rex-history] Could not read or store the collection cutoff:', error)
      return (await this.getInstallTime()) ?? Date.now()
    }
  }

  async getLastFetchTime(): Promise<number> {
    try {
      const result = await chrome.storage.local.get('webmunkHistoryLastFetch')
      if (result.webmunkHistoryLastFetch) {
        return result.webmunkHistoryLastFetch as number
      }

      // First run: seed the cursor at lookback_days BEFORE the install time, so
      // the backfill covers the lookback window leading up to enrollment (and
      // everything since). When rex-core can't supply an install time (older
      // rex-core, or not yet recorded), fall back to lookback_days before now.
      const now = Date.now()
      const lookbackDays = this.config?.lookback_days ?? DEFAULT_LOOKBACK_DAYS
      const lookbackMs = lookbackDays * 24 * 60 * 60 * 1000
      const installTime = await this.getInstallTime()
      const anchor = installTime ?? now
      return anchor - lookbackMs
    } catch (error) {
      console.error('[rex-history] Failed to get last fetch time:', error)
      return Date.now() - (DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    }
  }

  async setLastFetchTime(timestamp: number) {
    try {
      await chrome.storage.local.set({
        webmunkHistoryLastFetch: timestamp
      })
    } catch (error) {
      console.error('[rex-history] Failed to set last fetch time:', error)
      // A swallowed cursor-write failure (typically a full chrome.storage.local
      // quota) silently stalls collection: the cursor never advances, the walk
      // re-runs the same page forever, and no completion event fires — yet from
      // the backend this is indistinguishable from a healthy participant who
      // simply hasn't run yet. Emit a privacy-safe diagnostic so the stall and
      // its cause are visible server-side. Guarded so it can never itself throw.
      this.emitCursorWriteFailedDiagnostic(timestamp, error)
    }
  }

  private emitCursorWriteFailedDiagnostic(attemptedCursor: number, error: unknown): void {
    try {
      let errorName = 'unknown'
      let errorMessage = String(error)
      if (error instanceof Error) {
        errorName = error.name
        errorMessage = error.message
      }
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-cursor-write-failed',
        event_details: {
          error_name: errorName,
          error_message: errorMessage,
          attempted_cursor: attemptedCursor,
          date: Date.now()
        }
      })
    } catch (diagnosticError) {
      // A diagnostic must never become a new failure path.
      console.error('[rex-history] Failed to emit rex-history-cursor-write-failed diagnostic:', diagnosticError)
    }
  }

  private emitCollectionErrorDiagnostic(error: unknown): void {
    try {
      let errorName = 'unknown'
      let errorMessage = String(error)
      if (error instanceof Error) {
        errorName = error.name
        errorMessage = error.message
      }
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-collection-error',
        event_details: {
          error_name: errorName,
          error_message: errorMessage,
          date: Date.now()
        }
      })
    } catch (diagnosticError) {
      // A diagnostic must never become a new failure path.
      console.error('[rex-history] Failed to emit rex-history-collection-error diagnostic:', diagnosticError)
    }
  }

  collectHistory(eager = false): Promise<void> {
    if (this.status.isCollecting) {
      console.log('[rex-history] Collection already in progress, skipping')
      return Promise.resolve()
    }

    // Set the flag synchronously BEFORE any async work so that concurrent
    // callers see isCollecting immediately.
    this.status.isCollecting = true

    // IMPORTANT: Do not collect or send data until user has entered an identifier
    return this.hasIdentifier()
      .then((hasIdentifier) => {
        if (!hasIdentifier) {
          console.warn('[rex-history] No identifier set - collection will not start until identifier is provided')
          return Promise.reject(new Error('NO_IDENTIFIER'))
        }
        return this.loadConfiguration()
      })
      .then(() => this.waitForConfiguration())
      .then(() => {
        if (!this.config) {
          console.warn('[rex-history] No configuration available, skipping collection')
          return Promise.reject(new Error('NO_CONFIGURATION'))
        }

        console.log('[rex-history] Starting history collection')
        return this.saveStatus()
      })
      .then(() => this.runCollectionCycle(eager))
      .catch((error: unknown) => {
        if (error instanceof Error && (error.message === 'NO_IDENTIFIER' || error.message === 'NO_CONFIGURATION')) {
          return
        }

        console.error('[rex-history] Collection error:', error)
        // The cursor stays where the walk durably got to: moving it would
        // silently discard the unwalked range. Surface the error server-side
        // instead, where until now it reached only the participant's console.
        this.emitCollectionErrorDiagnostic(error)
      })
      .finally(() => {
        this.status.isCollecting = false
        return this.saveStatus().finally(() => {
          console.log('[rex-history] Collection complete')
        })
      })
  }

  private waitForConfiguration(): Promise<void> {
    if (this.config) {
      return Promise.resolve()
    }

    const deadlineMs = Date.now() + 1500
    const tryReload = (): Promise<void> => {
      if (this.config) {
        return Promise.resolve()
      }
      if (Date.now() >= deadlineMs) {
        return Promise.resolve()
      }

      return new Promise<void>((resolve) => {
        setTimeout(() => resolve(), 250)
      })
        .then(() => this.loadConfiguration())
        .then(() => tryReload())
    }

    return tryReload()
  }

  /** Runs one walk, holding its visit cache for exactly that long. */
  private async runCollectionCycle(eager: boolean): Promise<void> {
    this.visitCache = new Map()
    this.visitCacheSize = 0

    try {
      await this.walkWindows(eager)
    } finally {
      // Held only for the walk. Chrome keeps recording visits after it, so a
      // list carried into the next wake would be missing everything since.
      this.visitCache = null
      this.visitCacheSize = 0
    }
  }

  /**
   * Walk browsing history forward in fixed time windows.
   *
   * The cursor (webmunkHistoryLastFetch) is a wall-clock time that marches
   * monotonically from its seed (lookback_days before install time) toward
   * cycleNow. Each window [cursor, windowEnd) is fully closed — all its visits
   * processed — before the cursor advances to windowEnd. This replaces the old
   * startTime-only walk that advanced by max-visit-time and therefore depended
   * on chrome.history.search's newest-first ordering, which silently dropped
   * older visits and never finished on heavy histories.
   *
   * Per-wake the walk is bounded by a wall-clock budget (MV3 worker-lifetime
   * guard), enforced between windows and, inside a split window, between
   * sub-windows. Each fully-closed sub-window persists the cursor, so a
   * worker killed mid-window resumes at most one leaf back. When the budget
   * is hit before catching up to now, it emits a progress event and yields:
   * a periodic alarm resumes next cycle; an eager (offboarding) walk re-arms
   * an immediate alarm to continue back-to-back. collection-complete fires
   * only when the cursor actually reaches ~now.
   */
  private async walkWindows(eager: boolean): Promise<void> {
    const cycleNow = Date.now()
    const windowMs = (this.config?.collection_window_hours ?? DEFAULT_COLLECTION_WINDOW_HOURS) * 60 * 60 * 1000
    const budgetMs = this.config?.collection_walk_budget_ms ?? DEFAULT_WALK_BUDGET_MS
    const deadline = cycleNow + budgetMs
    let walkEnd = cycleNow

    if (this.config?.collect_after_install === false) {
      walkEnd = Math.min(cycleNow, await this.readOrStoreCollectionCutoff())
    }

    let cursor = await this.getLastFetchTime()
    if (cursor < walkEnd) {
      cursor = await this.advancePastStuckWindow(cursor, walkEnd, windowMs)
    }
    console.log(`[rex-history] Walking history from ${new Date(cursor).toISOString()} toward ${new Date(walkEnd).toISOString()} (eager=${eager})`)

    let collectedCount = 0
    let windowsThisWake = 0

    while (cursor < walkEnd) {
      // Always run at least one window per wake (windowsThisWake === 0) so a
      // zero/tiny budget still makes forward progress. After that, yield once
      // the wall-clock budget is spent.
      if (windowsThisWake > 0 && Date.now() >= deadline) {
        break
      }

      const windowEnd = Math.min(cursor + windowMs, walkEnd)
      const result = await this.collectWindow(cursor, windowEnd, deadline)
      collectedCount += result.collectedCount
      cursor = result.advancedTo
      // Persist after every closed sub-window run so a worker killed mid-walk
      // resumes exactly here on the next alarm rather than re-walking from the
      // window start.
      await this.setLastFetchTime(cursor)
      windowsThisWake++
    }

    const caughtUp = cursor >= walkEnd
    console.log(`[rex-history] Collected ${collectedCount} visits across ${windowsThisWake} window(s); caughtUp=${caughtUp}`)

    if (caughtUp && this.config?.generate_top_domains) {
      await this.generateTopDomainsList()
    }

    this.status.lastCollectionTime = Date.now()
    this.status.itemsCollected += collectedCount
    await this.setLastFetchTime(cursor)
    await this.saveStatus()

    if (caughtUp) {
      await this.emitCollectionComplete(collectedCount)
    } else {
      // More range remains. Emit a heartbeat (not complete) and, in eager mode,
      // re-arm an immediate alarm so the backfill continues without waiting for
      // the next periodic tick.
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-collection-progress',
        event_details: {
          collected_count: collectedCount,
          cursor,
          target: walkEnd,
          date: Date.now()
        }
      })
      if (eager) {
        this.rearmEagerAlarm()
      }
    }
  }

  /**
   * Wedge breaker: a wake that starts at the same cursor as the previous wake
   * means that wake persisted no progress (killed before closing one leaf).
   * Count consecutive same-cursor starts durably; past the limit, skip one
   * window and emit a server-visible diagnostic. Losing at most one window
   * beats the field failure mode of losing everything from the wedge onward.
   */
  private async advancePastStuckWindow(cursor: number, walkEnd: number, windowMs: number): Promise<number> {
    try {
      const stored = await chrome.storage.local.get(WALK_ATTEMPT_KEY)
      const attempt = stored[WALK_ATTEMPT_KEY] as
        | { cursor: number; attempts: number; firstAttemptAt: number }
        | undefined
      const maxAttempts = this.config?.collection_max_window_attempts ?? DEFAULT_MAX_WINDOW_ATTEMPTS
      const now = Date.now()

      if (attempt === undefined || attempt.cursor !== cursor) {
        await chrome.storage.local.set({ [WALK_ATTEMPT_KEY]: { cursor, attempts: 1, firstAttemptAt: now } })
        return cursor
      }

      if (attempt.attempts < maxAttempts) {
        await chrome.storage.local.set({
          [WALK_ATTEMPT_KEY]: { cursor, attempts: attempt.attempts + 1, firstAttemptAt: attempt.firstAttemptAt }
        })
        return cursor
      }

      const skippedTo = Math.min(cursor + windowMs, walkEnd)
      console.error(`[rex-history] Walk stuck at ${new Date(cursor).toISOString()} after ${attempt.attempts} attempts — skipping to ${new Date(skippedTo).toISOString()}`)
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-walk-stuck',
        event_details: {
          cursor,
          attempts: attempt.attempts,
          first_attempt_at: attempt.firstAttemptAt,
          skipped_to: skippedTo,
          date: now
        }
      })
      await this.setLastFetchTime(skippedTo)
      await chrome.storage.local.set({ [WALK_ATTEMPT_KEY]: { cursor: skippedTo, attempts: 1, firstAttemptAt: now } })
      return skippedTo
    } catch (error) {
      // Bookkeeping must never become a new way to block collection.
      console.error('[rex-history] Stuck-window bookkeeping failed:', error)
      return cursor
    }
  }

  /**
   * Collect every visit inside [windowStart, windowEnd). If the window returns a
   * full page it holds more URLs than one page can safely carry: split it toward
   * MIN_WINDOW_MS. A sub-MIN_WINDOW_MS window that still overflows is collected
   * best-effort and a privacy-safe overflow diagnostic is emitted — the walk
   * never wedges on one abnormally heavy stretch. Returns visits collected and
   * how far the window is durably closed (`advancedTo`); `advancedTo <
   * windowEnd` means the deadline was hit between sub-windows.
   */
  private async collectWindow(windowStart: number, windowEnd: number, deadline: number): Promise<WindowWalkResult> {
    const pageSize = this.config?.collection_page_size ?? DEFAULT_COLLECTION_PAGE_SIZE

    const historyItems = await chrome.history.search({
      text: '',
      startTime: windowStart,
      endTime: windowEnd,
      maxResults: pageSize
    })

    if (historyItems.length >= pageSize) {
      const span = windowEnd - windowStart
      if (span > MIN_WINDOW_MS) {
        // Split the window and process the halves in order. Persisting the
        // boundary after the first half closes means a worker killed in the
        // second half resumes at mid instead of re-walking (and re-uploading)
        // the whole window — the wedge observed in the field on dense
        // histories. Checking the deadline between halves keeps one wake's
        // work bounded while still guaranteeing at least one leaf of progress.
        const mid = windowStart + Math.floor(span / 2)
        const first = await this.collectWindow(windowStart, mid, deadline)
        if (first.advancedTo < mid) {
          return first
        }
        await this.setLastFetchTime(mid)
        if (Date.now() >= deadline) {
          return { collectedCount: first.collectedCount, advancedTo: mid }
        }
        const second = await this.collectWindow(mid, windowEnd, deadline)
        return {
          collectedCount: first.collectedCount + second.collectedCount,
          advancedTo: second.advancedTo
        }
      }
      // Floor reached and still over-full (e.g. a cluster of same-timestamp
      // visits). Re-fetch this minute uncapped so NO item is dropped, flag it,
      // and process the whole set. A one-minute window is small enough that an
      // uncapped fetch is safe, and this is the only way to avoid losing items
      // beyond the first page.
      this.emitWindowOverflowDiagnostic(windowStart, windowEnd, historyItems.length, pageSize)
      // Persist a durable marker BEFORE the uncapped fetch+process. If that work
      // exceeds the MV3 worker lifetime and the worker is killed mid-batch, this
      // marker is the only evidence that survives — loadStatus() reads it on the
      // next start to report and skip the poison window (see OVERFLOW_MARKER_KEY).
      await chrome.storage.local.set({
        [OVERFLOW_MARKER_KEY]: { windowStart, windowEnd, itemCount: historyItems.length, attemptedAt: Date.now() }
      })
      const allItems = await chrome.history.search({
        text: '',
        startTime: windowStart,
        endTime: windowEnd,
        maxResults: 0 // 0 = no limit (chrome.history.search treats 0 as unlimited)
      })
      const overflowResult = await this.processHistoryBatch(allItems, windowStart, windowEnd)
      // Survived the uncapped batch — clear the marker so a later worker start
      // does not mistake this window for a crash.
      await chrome.storage.local.remove(OVERFLOW_MARKER_KEY)
      return { collectedCount: overflowResult.collectedCount, advancedTo: windowEnd }
    }

    const batchResult = await this.processHistoryBatch(historyItems, windowStart, windowEnd)
    return { collectedCount: batchResult.collectedCount, advancedTo: windowEnd }
  }

  /**
   * Dispatch rex-history-collection-complete. Delays 1.1s when items were
   * collected so PDK's ~1s persist debounce expires and the whole queue flushes;
   * fires immediately when nothing was queued. Unchanged contract for the
   * offboarding consumer that releases its "Collecting Data" spinner on this.
   */
  private async emitCollectionComplete(collectedCount: number): Promise<void> {
    if (collectedCount > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1100))
    }
    persistEvent('pdk-app-event', {
      event_name: 'rex-history-collection-complete',
      event_details: {
        collected_count: collectedCount,
        date: Date.now()
      }
    })
  }

  private rearmEagerAlarm(): void {
    // ponytail: Chrome clamps alarm delays to a 1-minute minimum in production,
    // so an eager backfill resumes ~1 min later, not instantly. That is still
    // far better than waiting for the periodic interval and avoids busy-looping
    // the worker. If sub-minute resumption is ever needed, switch to a
    // self-messaging continuation instead of an alarm.
    chrome.alarms.create('rex-history-collection-eager', { delayInMinutes: 0.1 })
  }

  private emitWindowOverflowDiagnostic(windowStart: number, windowEnd: number, itemCount: number, pageSize: number): void {
    try {
      persistEvent('pdk-app-event', {
        event_name: 'rex-history-window-overflow',
        event_details: {
          window_start: windowStart,
          window_end: windowEnd,
          item_count: itemCount,
          page_size: pageSize,
          date: Date.now()
        }
      })
    } catch (diagnosticError) {
      console.error('[rex-history] Failed to emit rex-history-window-overflow diagnostic:', diagnosticError)
    }
  }

  /**
   * Every visit of a URL, from the walk's cache when it is already there.
   *
   * Caching stops once the walk is holding collection_visit_cache_max_visits,
   * so a profile with more heavy URLs than fit in a worker falls back to the
   * per-window fetch rather than growing without bound. Outside a walk the
   * cache is absent and every call goes to Chrome.
   */
  private async visitsForUrl(url: string): Promise<chrome.history.VisitItem[]> {
    const cached = this.visitCache?.get(url)

    if (cached !== undefined) {
      return cached
    }

    const visits = await chrome.history.getVisits({ url })
    const ceiling = this.config?.collection_visit_cache_max_visits ?? DEFAULT_VISIT_CACHE_MAX_VISITS

    if (this.visitCache !== null && this.visitCacheSize + visits.length <= ceiling) {
      this.visitCache.set(url, visits)
      this.visitCacheSize += visits.length
    }

    return visits
  }

  /**
   * How a URL is recorded, before any visit is attached.
   *
   * The address and title are recorded as Chrome reports them, so an aggregate
   * record for a URL whose visits are never enumerated resolves exactly as an
   * individual visit would.
   */
  private resolveRecordedUrl(item: chrome.history.HistoryItem): {
    recordedUrl: string;
    recordedTitle: string;
    registeredDomain: string;
  } {
    const url = item.url ?? ''

    const registeredDomain = this.safeRegisteredDomain(url)

    return { recordedUrl: url, recordedTitle: item.title || '', registeredDomain }
  }

  /**
   * True when a URL has more visits than a study is willing to enumerate.
   *
   * `visitCount` rides along on the search() result, so this costs nothing and,
   * unlike the visit list itself, is known before the expensive call.
   */
  private exceedsVisitCeiling(item: chrome.history.HistoryItem): boolean {
    const ceiling = this.config?.max_visits_per_url

    if (ceiling === undefined || ceiling <= 0) {
      return false
    }

    return (item.visitCount ?? 0) > ceiling
  }

  /**
   * Names a URL that a ceiling would have aggregated, while it is still being
   * collected in full.
   *
   * The address is recorded as the visit record would record it.
   */
  private async emitCeilingDiagnostic(
    item: chrome.history.HistoryItem,
    windowStart: number,
    windowEnd: number
  ): Promise<void> {
    try {
      const resolved = this.resolveRecordedUrl(item)

      persistEvent('pdk-app-event', {
        event_name: 'rex-history-visit-ceiling-exceeded',
        event_details: {
          recorded_url: resolved.recordedUrl,
          domain: resolved.registeredDomain,
          visit_count: item.visitCount,
          ceiling: this.config?.max_visits_per_url,
          window_start: windowStart,
          window_end: windowEnd,
          date: Date.now()
        }
      })
    } catch (diagnosticError) {
      console.error('[rex-history] Failed to emit rex-history-visit-ceiling-exceeded diagnostic:', diagnosticError)
    }
  }

  /**
   * One record standing in for every visit this URL has in this window.
   *
   * Emitted per window rather than per walk so the time profile survives: a URL
   * that is open all morning still says so, window by window. The per-window
   * visit count is deliberately absent, because counting them means the
   * enumeration this exists to avoid. `visit_count` is the profile-wide count,
   * the same field and meaning it carries on an ordinary record.
   */
  private async emitAggregateRecord(
    item: chrome.history.HistoryItem,
    windowStart: number,
    windowEnd: number
  ): Promise<void> {
    const resolved = this.resolveRecordedUrl(item)
    const categories = await this.categorizeUrl(item.url ?? '')

    console.log(`[rex-history] Logging event: rex-history-visit-aggregate (${item.visitCount} visits)`)
    persistEvent('rex-history-visit-aggregate', {
      url: resolved.recordedUrl,
      recorded_url: resolved.recordedUrl,
      domain: resolved.registeredDomain,
      title: resolved.recordedTitle,
      categories,

      // The window this record stands for. Individual visit times are not
      // available without the enumeration that was skipped.
      window_start: windowStart,
      window_end: windowEnd,

      history_item_id: item.id,
      last_visit_time: item.lastVisitTime,
      visit_count: item.visitCount,
      typed_count: item.typedCount
    }, windowStart)
  }

  private async processHistoryBatch(
    historyItems: chrome.history.HistoryItem[],
    windowStart: number,
    windowEnd: number
  ): Promise<{ collectedCount: number }> {
    let collectedCount = 0

    // Process each history item
    for (const item of historyItems) {
      if (!item.url) continue

      // Isolate each item: a single pathological record (e.g. a URL that makes
      // chrome.history.getVisits or list matching throw) must not abort the whole
      // batch. On failure we log, skip the record, and continue so the rest of the
      // batch is collected and the completion event still fires.
      // Tracks the operation in progress so a skip diagnostic can report which
      // step threw. Updated before each step that can reject.
      let failedStep = 'getVisits'
      try {
      // Ahead of the fetch, which is what a ceiling exists to avoid: getVisits
      // returns every visit a URL has ever had, and a URL this heavy costs
      // seconds to materialise and hours to upload one record at a time.
      if (this.exceedsVisitCeiling(item)) {
        if (this.config?.max_visits_per_url_warn_only === true) {
          // Report and then collect as normal, so a study can see which
          // participants a candidate ceiling would affect before it affects any.
          failedStep = 'ceiling-diagnostic'
          if (!this.shouldSkipUrl(item.url)) {
            await this.emitCeilingDiagnostic(item, windowStart, windowEnd)
          }
        } else {
          failedStep = 'aggregate'
          if (!this.shouldSkipUrl(item.url)) {
            await this.emitAggregateRecord(item, windowStart, windowEnd)
            collectedCount++
          }
          continue
        }
      }

      // Get visits for this item
      const visits = await this.visitsForUrl(item.url)

      for (const visit of visits) {
        // Process only visits inside this window [windowStart, windowEnd).
        // A search() page can include items whose other visits fall outside the
        // window (getVisits returns ALL of a URL's visits), so we filter here.
        // The half-open interval matches the cursor advancing to windowEnd: a
        // visit at exactly windowEnd belongs to the next window, not this one.
        if (!visit.visitTime || visit.visitTime < windowStart || visit.visitTime >= windowEnd) continue

        // Basic privacy filter: only process http(s) URLs (and skip everything else like file://).
        if (this.shouldSkipUrl(item.url)) {
          continue
        }

        failedStep = 'list-matching'
        const resolved = this.resolveRecordedUrl(item)
        const { recordedUrl, recordedTitle, registeredDomain } = resolved

        // Categorize against category lists
        failedStep = 'categorize'
        const categories = await this.categorizeUrl(item.url)

        // Dispatch event to all modules (PDK will pick it up for upload)
        failedStep = 'dispatch'
        console.log('[rex-history] Logging event: rex-history-visit')
        const visitPayload: HistoryVisitPayload = {
          url: recordedUrl,
          recorded_url: recordedUrl,
          domain: registeredDomain,
          title: recordedTitle,
          visit_time: visit.visitTime,
          transition_type: visit.transition,
          is_local: visit.isLocal,
          categories: categories,

          // Stable per-visit identifiers (useful for dedup + sequence reconstruction)
          visit_id: visit.visitId,
          referring_visit_id: visit.referringVisitId,

          // URL-level history item fields (useful context, low cost)
          history_item_id: item.id,
          last_visit_time: item.lastVisitTime,
          visit_count: item.visitCount,
          typed_count: item.typedCount
        }
        persistEvent('rex-history-visit', visitPayload, visit.visitTime)

        collectedCount++
      }
      } catch (error) {
        console.error(`[rex-history] Skipping history item due to error processing it: ${item.url}`, error)
        this.emitSkippedDiagnostic(item, failedStep, error)
      }
    }

    return { collectedCount }
  }

  /**
   * The registered domain of a URL, the host itself when the host has no
   * registered domain, as for an IP address, or 'not available' when the URL
   * has no host or cannot be parsed. Never throws.
   */
  private safeRegisteredDomain(url: string): string {
    const registeredDomain = registeredDomainOf(url)

    if (registeredDomain === '') {
      return 'not available'
    }

    return registeredDomain
  }

  /**
   * Privacy-safe shape descriptors for a URL: scheme, hostname length, and
   * whether it carries a query string. These help recognise a pathological
   * record (e.g. a giant URL, or one whose query string trips a redaction
   * regex) without exposing any URL content. Never throws.
   */
  private safeUrlShape(url: string): { scheme: string; hostname_length: number; has_query: boolean } {
    try {
      const parsed = new URL(url)
      return {
        scheme: parsed.protocol,
        hostname_length: parsed.hostname.length,
        has_query: parsed.search.length > 0
      }
    } catch {
      return { scheme: 'not available', hostname_length: 0, has_query: false }
    }
  }

  /**
   * Emit a privacy-safe diagnostic when a history item is skipped because
   * processing it threw. Researchers can see that (and why) a record was dropped
   * without the raw URL or title ever leaving the device.
   *
   * Deliberately omits the raw URL and title. The lengths, URL shape, error
   * details, and which step failed are enough to recognise a pathological record
   * and act on it server-side. Emitted in the pdk-app-event family so it does
   * not introduce a new data type.
   */
  private emitSkippedDiagnostic(item: chrome.history.HistoryItem, failedStep: string, error: unknown): void {
    try {
      const shape = item.url ? this.safeUrlShape(item.url) : { scheme: 'not available', hostname_length: 0, has_query: false }
      let errorName = 'unknown'
      let errorMessage = String(error)
      if (error instanceof Error) {
        errorName = error.name
        errorMessage = error.message
      }

      persistEvent('pdk-app-event', {
        event_name: 'rex-history-skipped',
        event_details: {
          domain: item.url ? this.safeRegisteredDomain(item.url) : 'not available',
          failed_step: failedStep,
          error_name: errorName,
          error_message: errorMessage,
          url_length: item.url ? item.url.length : 0,
          hostname_length: shape.hostname_length,
          title_length: item.title ? item.title.length : 0,
          scheme: shape.scheme,
          has_query: shape.has_query,
          visit_count: item.visitCount,
          history_item_id: item.id,
          date: Date.now()
        }
      })
    } catch (diagnosticError) {
      // A diagnostic must never become a new failure path.
      console.error('[rex-history] Failed to emit rex-history-skipped diagnostic:', diagnosticError)
    }
  }

  /**
   * Privacy baseline: skip URLs we should never collect/upload at all.
   */
  private shouldSkipUrl(url: string): boolean {
    if (this.recordAllUrls) {
      return false
    }

    // Only allow http(s) by default (privacy).
    return !(url.startsWith('http://') || url.startsWith('https://'))
  }

  async categorizeUrl(url: string): Promise<string[]> {
    if (!this.config || !this.config.category_lists) return []

    const lookup = this.categoryLookup

    if (lookup === null) {
      this.warnMissingCategoryLookup()
      return []
    }

    // Collect all matches with their pattern types
    const matches: Array<{ category: string; pattern_type: string }> = []

    for (const listName of this.config.category_lists) {
      try {
        const match = await lookup(url, listName)
        if (match && match.metadata?.category) {
          matches.push({
            category: match.metadata.category as string,
            pattern_type: match.pattern_type
          })
        }
      } catch (error) {
        console.error(`[rex-history] Error checking category list ${listName}:`, error)
      }
    }

    if (matches.length === 0) return []

    // Define specificity hierarchy (higher = more specific)
    const specificity: Record<string, number> = {
      'exact_url': 5,
      'regex': 4,
      'host_path_prefix': 3,
      'subdomain_wildcard': 2,
      'host': 2,
      'domain': 1
    }

    // Find the highest specificity level among matches
    const maxSpecificity = Math.max(...matches.map(m => specificity[m.pattern_type] || 0))

    // Return categories only from the most specific pattern type(s)
    // If multiple patterns at the same specificity level match, include all categories
    const categories = matches
      .filter(m => specificity[m.pattern_type] === maxSpecificity)
      .map(m => m.category)

    return categories
  }

  private warnMissingCategoryLookup(): void {
    if (this.missingCategoryLookupWarned || this.config?.category_lists.length === 0) return

    this.missingCategoryLookupWarned = true
    console.warn('[rex-history] category_lists is configured, but no category lookup is set: visits are recorded without categories. Call setCategoryLookup from the extension service worker.')
  }

  private warnMissingTopDomainsWriter(): void {
    if (this.missingTopDomainsWriterWarned) return

    this.missingTopDomainsWriterWarned = true
    console.warn('[rex-history] generate_top_domains is configured, but no top domains writer is set: the list is not generated. Call setTopDomainsWriter from the extension service worker.')
  }

  async generateTopDomainsList() {
    if (!this.config) return

    const writer = this.topDomainsWriter

    if (writer === null) {
      this.warnMissingTopDomainsWriter()
      return
    }

    console.log('[rex-history] Generating top domains list')

    try {
      // Get all history
      const historyItems = await chrome.history.search({
        text: '',
        startTime: 0,
        maxResults: 10000
      })

      // Count visits per domain
      const domainCounts = new Map<string, number>()

      for (const item of historyItems) {
        if (!item.url) continue

        try {
          const url = new URL(item.url)
          const hostname = url.hostname

          // Use psl to extract registered domain
          const parsed = psl.parse(hostname)
          const domain = (parsed.error === undefined && 'domain' in parsed && parsed.domain) ? parsed.domain : hostname

          // Increment count
          const currentCount = domainCounts.get(domain) || 0
          domainCounts.set(domain, currentCount + (item.visitCount || 1))
        } catch {
          // Skip invalid URLs
          continue
        }
      }

      // Sort by count and take top N
      const sortedDomains = Array.from(domainCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, this.config.top_domains_count)

      const entries: TopDomainEntry[] = sortedDomains.map(([domain, count]) => ({
        list_name: this.config!.top_domains_list_name,
        pattern: domain,
        pattern_type: 'domain',
        source: 'generated',
        metadata: {
          visit_count: count,
          generated_at: Date.now()
        }
      }))

      await writer(this.config.top_domains_list_name, entries)

      console.log(`[rex-history] Generated top ${sortedDomains.length} domains`)
    } catch {
      console.error('[rex-history] Error generating top domains list')
    }
  }

  handleMessage(message: REXMessage & { [key: string]: unknown }, sender: chrome.runtime.MessageSender | null, sendResponse: (response: REXMessageResponse) => void): boolean {
    console.log('[rex-history] Received message:', message.messageType)

    if (message.messageType === 'triggerHistoryCollection') {
      // Manual/offboarding trigger → eager backfill: walk to completion across
      // back-to-back wakes so the offboarding spinner releases ASAP.
      //
      // A caller on its own schedule passes eager: false to get one bounded
      // walk per call instead. Eager remains the default so that callers
      // predating this flag keep the behavior they were written against.
      const eager = message.eager !== false
      console.log(`[rex-history] Triggering manual collection (eager=${eager})`)
      this.collectHistory(eager).then(() => {
        sendResponse(successResponse(message.messageType))
      }).catch((error) => {
        sendResponse(errorResponse(message.messageType, error))
      })
      return true
    }

    if (message.messageType === 'resetHistoryCollection') {
      // Rewind the walk cursor to its first-run seed and re-collect. Callers
      // should expect already-collected visits to be re-emitted; pairing this
      // with clearing downstream storage is the caller's decision.
      //
      // An in-flight collection must finish first: collectHistory() silently
      // no-ops while isCollecting is true, and the in-flight walk would write
      // the cursor right back — turning the reset into a data-clearing no-op.
      console.log('[rex-history] Resetting collection cursor and re-collecting (eager)')

      const waitForIdle = (): Promise<void> => {
        if (this.status.isCollecting === false) {
          return Promise.resolve()
        }

        return new Promise((resolve) => {
          setTimeout(() => { waitForIdle().then(resolve) }, 250)
        })
      }

      waitForIdle()
        .then(() => chrome.storage.local.remove(['webmunkHistoryLastFetch', WALK_ATTEMPT_KEY]))
        .then(() => {
          // A reset restarts the count from zero; leaving the lifetime tally
          // makes a rescan look like it doubled the collected items.
          this.status.itemsCollected = 0
          return this.saveStatus()
        })
        .then(() => this.collectHistory(true))
        .then(() => {
          sendResponse(successResponse(message.messageType))
        })
        .catch((error) => {
          sendResponse(errorResponse(message.messageType, error))
        })
      return true
    }

    if (message.messageType === 'getHistoryStatus') {
      console.log('[rex-history] Sending status:', this.status)
      const statusResponse: REXHistoryStatusMessageResponse = {
        messageType: 'getHistoryStatus',
        handler: MODULE_NAME,
        outcome: 'success',
        status: this.status
      }
      sendResponse(statusResponse)
      return true
    }

    if (message.messageType === 'getOldestHistoryAge') {
      console.log('[rex-history] Searching for oldest history item')
      const lookbackDays = this.config?.lookback_days ?? DEFAULT_LOOKBACK_DAYS
      const lookbackMs = lookbackDays * 24 * 60 * 60 * 1000

      const sendAge = (ageSeconds: number | null) => {
        const ageResponse: REXHistoryOldestAgeMessageResponse = {
          messageType: 'getOldestHistoryAge',
          handler: MODULE_NAME,
          outcome: 'success',
          ageSeconds
        }
        sendResponse(ageResponse)
      }

      chrome.history.search({ text: '', startTime: 0, maxResults: 10000 })
        .then((items) => {
          if (items.length === 0) {
            console.log('[rex-history] getOldestHistoryAge: no history items found, ageSeconds=null')
            sendAge(null)
            return
          }

          const oldestVisitTime = items.reduce(
            (min, item) => Math.min(min, item.lastVisitTime ?? Date.now()),
            Date.now()
          )

          // If we received a full page and the oldest found is still under the lookback period,
          // there may be older items beyond the 10k limit — fetch one more page.
          if (items.length === 10000 && (Date.now() - oldestVisitTime) < lookbackMs) {
            console.log(`[rex-history] First 10k items are all under ${lookbackDays} days old, fetching another page`)
            chrome.history.search({ text: '', startTime: 0, endTime: oldestVisitTime - 1, maxResults: 10000 })
              .then((olderItems) => {
                const oldest = olderItems.reduce(
                  (min, item) => Math.min(min, item.lastVisitTime ?? oldestVisitTime),
                  oldestVisitTime
                )
                const ageSeconds = (Date.now() - oldest) / 1000
                console.log(`[rex-history] getOldestHistoryAge: oldest visit ${new Date(oldest).toISOString()}, ageSeconds=${ageSeconds} (${(ageSeconds / 86400).toFixed(1)} days)`)
                sendAge(ageSeconds)
              })
              .catch((error) => {
                const ageSeconds = (Date.now() - oldestVisitTime) / 1000
                console.warn('[rex-history] getOldestHistoryAge: second-page search failed, falling back to first-page oldest:', error)
                sendAge(ageSeconds)
              })
          } else {
            const ageSeconds = (Date.now() - oldestVisitTime) / 1000
            console.log(`[rex-history] getOldestHistoryAge: oldest visit ${new Date(oldestVisitTime).toISOString()}, ageSeconds=${ageSeconds} (${(ageSeconds / 86400).toFixed(1)} days)`)
            sendAge(ageSeconds)
          }
        })
        .catch((error) => {
          console.warn('[rex-history] getOldestHistoryAge: history search failed, ageSeconds=null:', error)
          sendAge(null)
        })
      return true
    }

    console.log('[rex-history] Unknown message type, not handling')
    return false
  }

}

const plugin = new HistoryServiceWorkerModule()

registerREXModule(plugin)

/**
 * Turns on category tagging. Without a lookup, visits carry an empty
 * `categories` list.
 */
export function setCategoryLookup(lookup: CategoryLookup, listsLoaded?: ListsLoadedCheck): void {
  plugin.setCategoryLookup(lookup, listsLoaded)
}

/**
 * Turns on writing the generated top domains list. Without a writer, the list
 * is not generated.
 */
export function setTopDomainsWriter(writer: TopDomainsWriter): void {
  plugin.setTopDomainsWriter(writer)
}

export default plugin
