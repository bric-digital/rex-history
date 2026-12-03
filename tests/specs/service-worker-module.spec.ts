import { test, expect } from '@playwright/test'

/**
 * Integration tests for the real HistoryServiceWorkerModule.
 *
 * Unlike service-worker.spec.js — which only exercises the chrome mock stubs —
 * these tests load test-shim.bundle.js, which instantiates the actual
 * HistoryServiceWorkerModule and registers an EventCaptureModule alongside it.
 * All assertions target real module behaviour.
 */

// ---------------------------------------------------------------------------
// Helpers (run inside browser page via page.evaluate)
// ---------------------------------------------------------------------------

/** Wait until setup() has written its initial status to storage. */
async function waitForModuleSetup(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => (window as any).__historyShimLoaded === true)
  await page.waitForFunction(
    () => (window as any).chrome.storage.local._data.webmunkHistoryStatus !== undefined
  )
}

/** Inject a complete history config + user identifier so the module will collect. */
async function seedConfigAndIdentifier(
  page: import('@playwright/test').Page,
  overrides: Record<string, unknown> = {}
) {
  await page.evaluate((overrides) => {
    ;(window as any).chrome.storage.local._data.rexIdentifier = 'test-participant-001'
    ;(window as any).chrome.storage.local._data.REXConfiguration = {
      history: {
        collection_interval_minutes: 60,
        lookback_days: 7,
        category_lists: [],
        generate_top_domains: false,
        top_domains_count: 50,
        top_domains_list_name: 'top-domains',
        ...overrides
      }
    }
  }, overrides)
}

/** Add a mock history item with one visit. */
async function addHistoryItem(
  page: import('@playwright/test').Page,
  url: string,
  title: string,
  visitTime: number
) {
  await page.evaluate(({ url, title, visitTime }) => {
    ;(window as any).chrome.history._items.push({
      id: String(Date.now() + Math.random()),
      url,
      title,
      lastVisitTime: visitTime,
      visitCount: 1,
      typedCount: 0,
      _visits: [{ visitId: String(Date.now()), visitTime, transition: 'typed' }]
    })
  }, { url, title, visitTime })
}

/** Wait for history collection to finish (isCollecting → false). */
async function waitForCollectionComplete(page: import('@playwright/test').Page) {
  await page.waitForFunction(
    () => {
      const status = (window as any).chrome.storage.local._data.webmunkHistoryStatus
      return status && status.isCollecting === false && status.lastCollectionTime !== undefined
    },
    { timeout: 10_000 }
  )
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

test.describe('HistoryServiceWorkerModule — Initialization', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
  })

  test('setup() writes initial status to storage', async ({ page }) => {
    const status = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus
    )
    expect(status).toBeTruthy()
    expect(status.isCollecting).toBe(false)
  })

  test('without a server config, configSource is "none"', async ({ page }) => {
    const status = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus
    )
    expect(status.configSource).toBe('none')
  })

  test('with a server config, configSource is "server"', async ({ page }) => {
    await seedConfigAndIdentifier(page)

    // Fire the storage change listener so the module reacts to the new config.
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })

    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )

    const status = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus
    )
    expect(status.configSource).toBe('server')
  })
})

test.describe('HistoryServiceWorkerModule — Alarm Setup', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
  })

  test('alarm is created after config + identifier are available', async ({ page }) => {
    await seedConfigAndIdentifier(page, { collection_interval_minutes: 30 })

    // Re-set storage to trigger the onChanged listener.
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })

    await page.waitForFunction(
      () => !!(window as any).chrome.alarms._alarms['rex-history-collection'],
      { timeout: 5_000 }
    )

    const alarm = await page.evaluate(
      () => (window as any).chrome.alarms._alarms['rex-history-collection']
    )
    expect(alarm).toBeTruthy()
    expect(alarm.periodInMinutes).toBe(30)
  })

  test('no alarm is created when there is no user identifier', async ({ page }) => {
    // Set config but no identifier.
    await page.evaluate(() => {
      ;(window as any).chrome.storage.local._data.REXConfiguration = {
        history: { collection_interval_minutes: 60, lookback_days: 7 }
      }
    })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })

    // Give the module a moment to react.
    await page.waitForTimeout(300)

    const alarm = await page.evaluate(
      () => (window as any).chrome.alarms._alarms['rex-history-collection']
    )
    expect(alarm).toBeUndefined()
  })
})

test.describe('HistoryServiceWorkerModule — Message Handling', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
  })

  test('getHistoryStatus returns the current module status', async ({ page }) => {
    const response = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'getHistoryStatus' })
    )
    expect(response).toBeTruthy()
    expect(response.status.isCollecting).toBe(false)
  })

  test('triggerHistoryCollection returns success (no identifier → resolves cleanly)', async ({ page }) => {
    // Without an identifier the module exits the collection promise chain safely.
    const response = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'triggerHistoryCollection' })
    )
    // The module resolves with success once the collect promise chain settles.
    expect(response).toBeTruthy()
    expect(response.outcome).toBe('success')
  })
})

test.describe('HistoryServiceWorkerModule — URL Filtering (shouldSkipUrl)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    // Trigger config load.
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('non-http(s) URLs are not collected as events', async ({ page }) => {
    const now = Date.now()

    // Add non-HTTP items that should be skipped.
    await page.evaluate((now) => {
      const skipUrls = [
        'file:///Users/test/file.txt',
        'chrome://extensions/',
        'about:blank',
        'ftp://example.com/file.zip'
      ]
      for (const url of skipUrls) {
        ;(window as any).chrome.history._items.push({
          id: String(Math.random()),
          url,
          title: 'Skip me',
          lastVisitTime: now,
          visitCount: 1,
          typedCount: 0,
          _visits: [{ visitId: String(Math.random()), visitTime: now, transition: 'typed' }]
        })
      }
    }, now)

    // Reset captured events before collection.
    await page.evaluate(() => { (window as any).__capturedEvents = [] })

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    // None of the non-http URLs should have produced a rex-history-visit event.
    const visitEvents = events.filter((e) => e.name === 'rex-history-visit')
    expect(visitEvents).toHaveLength(0)
  })

  test('http and https URLs are collected as events', async ({ page }) => {
    const now = Date.now()

    await addHistoryItem(page, 'https://www.example.com', 'Example', now - 1000)
    await addHistoryItem(page, 'http://another.example.org/path', 'Another', now - 2000)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )
    expect(events.length).toBeGreaterThanOrEqual(2)
    const urls = events.map((e) => e.url as string)
    expect(urls).toContain('https://www.example.com')
    expect(urls).toContain('http://another.example.org/path')
  })

  test('a visit is sent as a persistEvent message timed at the visit', async ({ page }) => {
    const visitTime = Date.now() - 3000

    await addHistoryItem(page, 'https://www.example.com/persisted', 'Persisted', visitTime)

    await page.evaluate(() => { (window as any).__capturedMessages = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const sent = await page.evaluate(() => {
      const messages = (window as any).__capturedMessages as any[]
      const visit = messages.find((m) => m.name === 'rex-history-visit' && m.payload.url === 'https://www.example.com/persisted')

      if (visit === undefined) {
        return null
      }

      return {
        messageType: visit.messageType,
        source: visit.source,
        when: visit.when.timestamp(),
        payloadKeys: Object.keys(visit.payload),
        visitTime: visit.payload.visit_time
      }
    })

    expect(sent).not.toBeNull()
    expect(sent!.messageType).toBe('persistEvent')
    expect(sent!.source).toBe('rex-history')
    expect(sent!.when).toBe(visitTime)
    expect(sent!.visitTime).toBe(visitTime)
    expect(sent!.payloadKeys).not.toContain('name')
    expect(sent!.payloadKeys).not.toContain('date')
  })
})

test.describe('HistoryServiceWorkerModule — Category lists not loaded', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
  })

  test('a visit is still recorded, with no categories, when its category list has not loaded', async ({ page }) => {
    const now = Date.now()
    await page.evaluate(() => {
      const w = window as any
      w.__setCategoryLookup(w.__listUtils.matchDomainAgainstList)
    })
    await seedConfigAndIdentifier(page, { category_lists: ['social-media-categories'] })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )

    await addHistoryItem(page, 'https://www.facebook.com/profile', 'Facebook Profile', now - 500)
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )
    expect(events).toHaveLength(1)
    expect(events[0]!.url).toBe('https://www.facebook.com/profile')
    expect(events[0]!.categories).toEqual([])
  })
})

/** Seed config and identifier, store them, and wait for the module to load the config. */
async function loadConfig(page: import('@playwright/test').Page, overrides: Record<string, unknown>) {
  await seedConfigAndIdentifier(page, overrides)
  await page.evaluate(async () => {
    await window.chrome.storage.local.set(
      (window as any).chrome.storage.local._data
    )
  })
  await page.waitForFunction(
    () =>
      (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
    { timeout: 5_000 }
  )
}

/** Run one collection and return the rex-history-visit records it sent. */
async function collectVisits(page: import('@playwright/test').Page): Promise<Record<string, unknown>[]> {
  await page.evaluate(() => { (window as any).__capturedEvents = [] })
  await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
  await waitForCollectionComplete(page)

  return page.evaluate(
    () =>
      ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
        (e) => e.name === 'rex-history-visit'
      )
  )
}

test.describe('HistoryServiceWorkerModule: category lookup supplied by the host', () => {
  test('without a lookup, a visit matching a loaded category list has no categories, and one warning is logged', async ({ page }) => {
    const warnings: string[] = []
    page.on('console', (message) => {
      if (message.type() === 'warning' && message.text().includes('no category lookup')) {
        warnings.push(message.text())
      }
    })

    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await page.evaluate(async () => {
      await (window as any).__listUtils.createListEntry({
        list_name: 'social-categories',
        pattern: 'facebook.com',
        pattern_type: 'domain',
        source: 'backend',
        metadata: { category: 'social' }
      })
    })
    await loadConfig(page, { category_lists: ['social-categories'] })

    const now = Date.now()
    await addHistoryItem(page, 'https://www.facebook.com/one', 'One', now - 900)
    await addHistoryItem(page, 'https://www.facebook.com/two', 'Two', now - 800)
    const events = await collectVisits(page)

    expect(events).toHaveLength(2)
    expect(events.map((e) => e.categories)).toEqual([[], []])
    expect(warnings).toHaveLength(1)

    const status = await page.evaluate(() => (window as any).chrome.storage.local._data.webmunkHistoryStatus)
    expect(status.listsReady).toBe(false)
  })

  test('with a lookup, a visit is tagged with the categories of its most specific match', async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await page.evaluate(() => {
      const matches: Record<string, unknown> = {
        'broad-list': { pattern_type: 'domain', metadata: { category: 'broad' } },
        'exact-list': { pattern_type: 'exact_url', metadata: { category: 'exact' } },
        'empty-list': null
      }
      ;(window as any).__setCategoryLookup(async (_url: string, listName: string) => matches[listName])
    })
    await loadConfig(page, { category_lists: ['broad-list', 'exact-list', 'empty-list'] })

    await addHistoryItem(page, 'https://www.example.com/page', 'Page', Date.now() - 500)
    const events = await collectVisits(page)

    expect(events).toHaveLength(1)
    expect(events[0]!.categories).toEqual(['exact'])
  })
})

test.describe('HistoryServiceWorkerModule: top domains writer supplied by the host', () => {
  test('a completed collection hands the top domains list to the writer', async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await page.evaluate(() => {
      const w = window as any
      w.__writtenTopDomains = []
      w.__setTopDomainsWriter(async (listName: string, entries: unknown[]) => {
        w.__writtenTopDomains.push({ listName, entries })
      })
    })
    await loadConfig(page, { generate_top_domains: true, top_domains_count: 1 })

    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com/a', 'A', now - 900)
    await addHistoryItem(page, 'https://news.example.com/b', 'B', now - 800)
    await addHistoryItem(page, 'https://www.other.org/c', 'C', now - 700)
    await collectVisits(page)

    const written = await page.evaluate(() => (window as any).__writtenTopDomains)
    expect(written).toHaveLength(1)
    expect(written[0].listName).toBe('top-domains')
    expect(written[0].entries).toHaveLength(1)
    expect(written[0].entries[0]).toMatchObject({
      list_name: 'top-domains',
      pattern: 'example.com',
      pattern_type: 'domain',
      source: 'generated',
      metadata: { visit_count: 2 }
    })
  })

  test('without a writer, collection still completes and records visits', async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await loadConfig(page, { generate_top_domains: true })

    await addHistoryItem(page, 'https://www.example.com/a', 'A', Date.now() - 500)
    const events = await collectVisits(page)

    expect(events).toHaveLength(1)
  })
})

test.describe('HistoryServiceWorkerModule — getOldestHistoryAge Message', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('returns null ageSeconds when history is empty', async ({ page }) => {
    // Ensure history is empty
    await page.evaluate(() => { (window as any).chrome.history._items = [] })

    const response = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'getOldestHistoryAge' })
    )
    expect(response).toBeTruthy()
    expect(response.ageSeconds).toBeNull()
  })

  test('returns ageSeconds as a number when history items exist', async ({ page }) => {
    const now = Date.now()
    const oldTime = now - 5 * 24 * 60 * 60 * 1000 // 5 days ago

    await page.evaluate(() => { (window as any).chrome.history._items = [] })
    await addHistoryItem(page, 'https://www.example.com', 'Example', oldTime)

    const response = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'getOldestHistoryAge' })
    )
    expect(response).toBeTruthy()
    expect(typeof response.ageSeconds).toBe('number')
    // Should be approximately 5 days in seconds, give 60s tolerance
    expect(response.ageSeconds).toBeGreaterThan(5 * 24 * 60 * 60 - 60)
    expect(response.ageSeconds).toBeLessThan(5 * 24 * 60 * 60 + 60)
  })

  test('returns age of the oldest item when multiple items exist', async ({ page }) => {
    const now = Date.now()
    await page.evaluate(() => { (window as any).chrome.history._items = [] })

    // Add items at different ages; oldest is 10 days ago
    await addHistoryItem(page, 'https://www.recent.com', 'Recent', now - 1 * 24 * 60 * 60 * 1000)
    await addHistoryItem(page, 'https://www.oldest.com', 'Oldest', now - 10 * 24 * 60 * 60 * 1000)
    await addHistoryItem(page, 'https://www.middle.com', 'Middle', now - 5 * 24 * 60 * 60 * 1000)

    const response = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'getOldestHistoryAge' })
    )
    expect(typeof response.ageSeconds).toBe('number')
    // Must be at least 10 days
    expect(response.ageSeconds).toBeGreaterThan(10 * 24 * 60 * 60 - 60)
  })
})

test.describe('HistoryServiceWorkerModule — Collection & Event Payload', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('collection increments itemsCollected in status', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com', 'Example', now - 1000)

    const before = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus.itemsCollected as number
    )

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const after = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus.itemsCollected as number
    )
    expect(after).toBeGreaterThan(before)
  })

  test('dispatched events include expected fields', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com', 'Example Domain', now - 500)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )

    expect(events.length).toBeGreaterThanOrEqual(1)
    const event = events[0]!
    expect(event.name).toBe('rex-history-visit')
    expect(typeof event.url).toBe('string')
    expect(typeof event.domain).toBe('string')
    expect(typeof event.visit_time).toBe('number')
    expect(typeof event.transition_type).toBe('string')
    expect(Array.isArray(event.categories)).toBe(true)
  })

  test('event domain is extracted from URL using psl', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://mail.example.co.uk/inbox', 'Mail', now - 500)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit' && (e.url as string).includes('example.co.uk')
        )
    )

    expect(events.length).toBeGreaterThanOrEqual(1)
    // psl should extract the registered domain, not the full hostname
    expect(events[0]!.domain).toBe('example.co.uk')
  })

  test('an IP address is recorded as its own domain', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'http://192.168.0.1/admin', 'Router', now - 500)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit' && (e.url as string).includes('192.168.0.1')
        )
    )

    expect(events.length).toBeGreaterThanOrEqual(1)
    expect(events[0]!.domain).toBe('192.168.0.1')
  })

  test('an address with no host has no domain', async ({ page }) => {
    const now = Date.now()
    await seedConfigAndIdentifier(page, { record_all_urls: true })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.effectiveConfig?.record_all_urls === true,
      { timeout: 5_000 }
    )
    await addHistoryItem(page, 'about:blank', 'Blank', now - 500)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit' && e.url === 'about:blank'
        )
    )

    expect(events).toHaveLength(1)
    expect(events[0]!.domain).toBe('not available')
  })

  test('collection does not run when no identifier is set', async ({ page }) => {
    // Remove the identifier that seedConfigAndIdentifier set.
    await page.evaluate(() => {
      delete (window as any).chrome.storage.local._data.rexIdentifier
    })

    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com', 'Example', now - 500)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })

    // Give the module time to react (it should bail out quickly with NO_IDENTIFIER).
    await page.waitForTimeout(500)

    const events = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )
    expect(events).toHaveLength(0)
  })

  test('second collection cycle captures visits added after the first cycle', async ({ page }) => {
    // Add a history item and run the first collection cycle.
    const t1 = Date.now() - 2000
    await addHistoryItem(page, 'https://www.first.com', 'First', t1)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const firstCycleEvents = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )
    const firstUrls = firstCycleEvents.map((e) => e.url)
    expect(firstUrls).toContain('https://www.first.com')

    // Add a second history item AFTER the first cycle completed, then run a
    // second cycle. The cursor must not have jumped past this visit.
    const t2 = Date.now()
    await addHistoryItem(page, 'https://www.second.com', 'Second', t2)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const secondCycleEvents = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[]).filter(
          (e) => e.name === 'rex-history-visit'
        )
    )
    const secondUrls = secondCycleEvents.map((e) => e.url)
    expect(secondUrls).toContain('https://www.second.com')
  })
})

test.describe('HistoryServiceWorkerModule — Bad-Record Resilience', () => {
  /**
   * Wait until a collection cycle has settled (isCollecting back to false).
   * Unlike waitForCollectionComplete, this does NOT require lastCollectionTime,
   * so it still returns when a cycle aborts early — exactly the case under test.
   */
  async function waitForCollectionSettled(page: import('@playwright/test').Page) {
    // Let the alarm handler flip isCollecting to true first, then wait for false.
    await page.waitForFunction(
      () => {
        const status = (window as any).chrome.storage.local._data.webmunkHistoryStatus
        return status && status.isCollecting === false
      },
      { timeout: 10_000 }
    )
  }

  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('a record whose getVisits throws does not stop the rest of the batch', async ({ page }) => {
    const now = Date.now()

    // Three items. The middle one is "poison": getVisits rejects for its URL,
    // mimicking a pathological record in a participant's history. Items before
    // AND after it must still be collected, and the completion event must fire.
    await addHistoryItem(page, 'https://www.before.com', 'Before', now - 3000)
    await addHistoryItem(page, 'https://www.poison.com', 'Poison', now - 2000)
    await addHistoryItem(page, 'https://www.after.com', 'After', now - 1000)

    // Make getVisits throw only for the poison URL, leaving others intact.
    await page.evaluate(() => {
      const history = (window as any).chrome.history
      const originalGetVisits = history.getVisits
      history.getVisits = async ({ url }: { url: string }) => {
        if (url === 'https://www.poison.com') {
          throw new Error('simulated chrome.history.getVisits failure')
        }
        return originalGetVisits({ url })
      }
    })

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionSettled(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )

    const visitUrls = events
      .filter((e) => e.name === 'rex-history-visit')
      .map((e) => e.url as string)

    // The good records on either side of the poison record must survive.
    expect(visitUrls).toContain('https://www.before.com')
    expect(visitUrls).toContain('https://www.after.com')

    // The completion event must still be dispatched so downstream consumers
    // (offboarding, researcher dashboards) know history collection finished.
    const completed = events.some(
      (e) => e.event_name === 'rex-history-collection-complete'
    )
    expect(completed).toBe(true)
  })

  test('a skipped record emits a privacy-safe rex-history-skipped diagnostic event', async ({ page }) => {
    const now = Date.now()

    await addHistoryItem(page, 'https://www.poison.com/secret-path?token=abc', 'Sensitive Title', now - 2000)

    await page.evaluate(() => {
      const history = (window as any).chrome.history
      const originalGetVisits = history.getVisits
      history.getVisits = async ({ url }: { url: string }) => {
        if (url.startsWith('https://www.poison.com')) {
          throw new Error('simulated chrome.history.getVisits failure')
        }
        return originalGetVisits({ url })
      }
    })

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionSettled(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )

    // Emitted in the pdk-app-event family (no new data type for the backend).
    const skipped = events.find(
      (e) => e.name === 'pdk-app-event' && e.event_name === 'rex-history-skipped'
    )
    expect(skipped).toBeTruthy()

    const details = skipped!.event_details as Record<string, unknown>

    // Researcher-useful, privacy-safe diagnostic fields.
    expect(details.domain).toBe('poison.com')
    expect(details.failed_step).toBe('getVisits')
    expect(typeof details.error_name).toBe('string')
    expect(typeof details.error_message).toBe('string')
    expect(details.url_length).toBe('https://www.poison.com/secret-path?token=abc'.length)
    expect(details.hostname_length).toBe('www.poison.com'.length)
    expect(details.title_length).toBe('Sensitive Title'.length)
    expect(details.scheme).toBe('https:')
    expect(details.has_query).toBe(true)
    expect(details.history_item_id).toBeTruthy()

    // Privacy: the raw URL and title must NEVER appear in the diagnostic.
    const serialized = JSON.stringify(skipped)
    expect(serialized).not.toContain('secret-path')
    expect(serialized).not.toContain('token=abc')
    expect(serialized).not.toContain('Sensitive Title')
  })
})

test.describe('HistoryServiceWorkerModule — Stranded isCollecting flag (Defect D)', () => {
  /**
   * Reproduces the permanent wedge: in MV3 the service worker can be suspended
   * mid-collection, after collectHistory() has set isCollecting and persisted it
   * but before the .finally() that resets it. On the next worker start,
   * loadStatus() reads the stranded `true` back from storage, and the guard at
   * the top of collectHistory() then skips every future collection forever.
   *
   * The fix: isCollecting is in-memory concurrency state for a single worker
   * lifetime and must never block a fresh worker. A restart must always start
   * collectable, regardless of what is in storage.
   */
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('a worker restart with a stranded isCollecting:true still collects', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com', 'Example', now - 1000)

    // Simulate the post-suspension state: storage carries isCollecting:true that
    // the previous (killed) worker never got to reset. Then re-run loadStatus()
    // to mimic a fresh worker reading that state on start.
    await page.evaluate(async () => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryStatus = { ...data.webmunkHistoryStatus, isCollecting: true }
      await window.chrome.storage.local.set(data)
      // Mirror what setup() does on a worker restart.
      await (window as any).__historyPlugin.loadStatus()
    })

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    const visitUrls = events
      .filter((e) => e.name === 'rex-history-visit')
      .map((e) => e.url as string)

    // If the stranded flag still wedged the worker, no visit would ever be
    // collected and this would be empty.
    expect(visitUrls).toContain('https://www.example.com')
  })

  test('loadStatus() clears a stranded isCollecting on worker start', async ({ page }) => {
    // The self-heal contract: a worker reading a stranded `true` from storage
    // must come up with isCollecting false, so the guard in collectHistory()
    // does not skip every future cycle. This is what unwedges participants who
    // were suspended mid-cycle on a previous build.
    const collectingAfterLoad = await page.evaluate(async () => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryStatus = { ...data.webmunkHistoryStatus, isCollecting: true }
      await window.chrome.storage.local.set(data)

      const plugin = (window as any).__historyPlugin
      await plugin.loadStatus()
      return plugin.status.isCollecting as boolean
    })

    expect(collectingAfterLoad).toBe(false)
  })
})

test.describe('HistoryServiceWorkerModule — Windowed collection walk', () => {
  /**
   * The collection walk steps forward through fixed time windows
   * [cursor, cursor+window) bounded by BOTH startTime and endTime, processing
   * visits strictly inside each window before advancing the cursor to the
   * window end. This replaces the old startTime-only, advance-by-max-visit-time
   * walk, whose dependence on chrome.history.search's newest-first ordering
   * meant older visits behind newer ones were never collected and heavy
   * histories never finished within the MV3 worker lifetime.
   */
  async function setupWindowed(
    page: import('@playwright/test').Page,
    overrides: Record<string, unknown> = {}
  ) {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page, overrides)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set((window as any).chrome.storage.local._data)
    })
    await page.waitForFunction(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  }

  /** Settle on isCollecting=false without requiring a completion event. */
  async function waitForSettled(page: import('@playwright/test').Page) {
    await page.waitForFunction(
      () => {
        const s = (window as any).chrome.storage.local._data.webmunkHistoryStatus
        return s && s.isCollecting === false && s.lastCollectionTime !== undefined
      },
      { timeout: 10_000 }
    )
  }

  function visitUrls(page: import('@playwright/test').Page) {
    return page.evaluate(() =>
      ((window as any).__capturedEvents as Record<string, unknown>[])
        .filter((e) => e.name === 'rex-history-visit')
        .map((e) => e.url as string)
    )
  }

  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR

  test('collects visits spread across many windows', async ({ page }) => {
    // lookback 7d, 1h windows → ~168 windows. Seed one visit per day for 6 days;
    // every one must be collected regardless of how many empty windows lie between.
    await setupWindowed(page, { lookback_days: 7, collection_window_hours: 1 })
    const now = Date.now()
    const seeded: string[] = []
    for (let d = 1; d <= 6; d++) {
      const url = `https://day${d}.example.com/`
      seeded.push(url)
      await addHistoryItem(page, url, `Day ${d}`, now - d * DAY + HOUR)
    }

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const urls = await visitUrls(page)
    for (const url of seeded) {
      expect(urls).toContain(url)
    }
  })

  test('old visit behind a newer one is not skipped (backwards-walk regression)', async ({ page }) => {
    // The exact failure: a newest-first page would advance the cursor past the
    // old visit, which then never gets collected. Windowed walk must collect both.
    await setupWindowed(page, { lookback_days: 7, collection_window_hours: 1 })
    const now = Date.now()
    await addHistoryItem(page, 'https://old.example.com/', 'Old', now - 5 * DAY)
    await addHistoryItem(page, 'https://new.example.com/', 'New', now - 1 * HOUR)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://old.example.com/')
    expect(urls).toContain('https://new.example.com/')
  })

  test('budget exhaustion emits progress (not complete) and persists a mid-walk cursor', async ({ page }) => {
    // A tiny walk budget forces the cycle to stop before catching up to now.
    // Expect: progress event, NO complete event, cursor advanced but < now.
    await setupWindowed(page, {
      lookback_days: 30,
      collection_window_hours: 1,
      collection_walk_budget_ms: 0 // stop after the first window every cycle
    })
    const now = Date.now()
    // Visit early in the lookback window so the first 1h window has work but
    // there's still far more range to cover before reaching now.
    await addHistoryItem(page, 'https://early.example.com/', 'Early', now - 29 * DAY)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForSettled(page)

    const events = await page.evaluate(() => (window as any).__capturedEvents as Record<string, unknown>[])
    const hasComplete = events.some((e) => e.event_name === 'rex-history-collection-complete')
    const hasProgress = events.some((e) => e.event_name === 'rex-history-collection-progress')
    expect(hasProgress).toBe(true)
    expect(hasComplete).toBe(false)

    const cursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    expect(cursor).toBeGreaterThan(now - 30 * DAY)
    expect(cursor).toBeLessThan(now)
  })

  test('resumes from a persisted cursor after a cold worker start (adversarial MV3)', async ({ page }) => {
    // Persist a mid-history cursor as a suspended-then-restarted worker would
    // have left it. A fresh cycle must resume from there, not re-walk lookback.
    await setupWindowed(page, { lookback_days: 30, collection_window_hours: 1 })
    const now = Date.now()
    const resumeFrom = now - 2 * HOUR
    await page.evaluate(async (resumeFrom) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = resumeFrom
      await window.chrome.storage.local.set(data)
    }, resumeFrom)

    // One visit BEFORE the resume cursor (must be skipped — already collected)
    // and one AFTER (must be collected on resume).
    await addHistoryItem(page, 'https://already.example.com/', 'Already', now - 10 * DAY)
    await addHistoryItem(page, 'https://fresh.example.com/', 'Fresh', now - 1 * HOUR)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://fresh.example.com/')
    expect(urls).not.toContain('https://already.example.com/')
  })

  test('fires collection-complete exactly once when caught up to now', async ({ page }) => {
    await setupWindowed(page, { lookback_days: 7, collection_window_hours: 1 })
    const now = Date.now()
    await addHistoryItem(page, 'https://x.example.com/', 'X', now - 2 * HOUR)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const completes = await page.evaluate(() =>
      ((window as any).__capturedEvents as Record<string, unknown>[])
        .filter((e) => e.event_name === 'rex-history-collection-complete')
    )
    expect(completes.length).toBe(1)

    const cursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    // Cursor reaches ~now (within a window of it).
    expect(cursor).toBeGreaterThanOrEqual(now - HOUR)
  })

  test('eager trigger backfills a large range to completion via re-armed alarms', async ({ page }) => {
    // triggerHistoryCollection (offboarding path) must finish even when each
    // wake's budget covers only part of the range, by re-arming an immediate
    // alarm. We simulate the re-arm by re-firing the alarm whenever an eager
    // cycle settles without completing, then assert completion is reached.
    await setupWindowed(page, {
      lookback_days: 10,
      collection_window_hours: 24,
      collection_walk_budget_ms: 0 // one window per wake → forces multiple wakes
    })
    const now = Date.now()
    await addHistoryItem(page, 'https://b1.example.com/', 'B1', now - 9 * DAY)
    await addHistoryItem(page, 'https://b2.example.com/', 'B2', now - 5 * DAY)
    await addHistoryItem(page, 'https://b3.example.com/', 'B3', now - 1 * DAY)

    const completed = await page.evaluate(async () => {
      ;(window as any).__capturedEvents = []
      const plugin = (window as any).__historyPlugin
      // Eager backfill, then keep re-firing while it re-arms (mimics the
      // immediate alarm the implementation schedules between eager wakes).
      for (let i = 0; i < 30; i++) {
        await plugin.collectHistory(true) // eager = true
        const done = ((window as any).__capturedEvents as Record<string, unknown>[])
          .some((e) => e.event_name === 'rex-history-collection-complete')
        if (done) return true
      }
      return false
    })
    expect(completed).toBe(true)

    const urls = await visitUrls(page)
    expect(urls).toEqual(expect.arrayContaining([
      'https://b1.example.com/', 'https://b2.example.com/', 'https://b3.example.com/'
    ]))
  })

  test('first-run seed is lookback_days BEFORE install time', async ({ page }) => {
    // Install was 2 days ago; lookback is 5 days → seed = 7 days before now.
    // A visit 10 days ago (before the seed) must NOT be collected; visits
    // 4 and 6 days ago (after the seed, i.e. within the lookback window leading
    // up to install) MUST be collected even though they predate install. The
    // 6-day visit is collected only when the seed is anchored at install time.
    const now = Date.now()
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await page.evaluate((installTime) => {
      ;(window as any).chrome.storage.local._data.rexInstallTimestamp = installTime
    }, now - 2 * DAY)
    await seedConfigAndIdentifier(page, { lookback_days: 5, collection_window_hours: 24 })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set((window as any).chrome.storage.local._data)
    })
    await page.waitForFunction(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )

    // Seed = install(−2d) − lookback(5d) = −7d from now.
    await addHistoryItem(page, 'https://beforeseed.example.com/', 'BeforeSeed', now - 10 * DAY)
    await addHistoryItem(page, 'https://withinwindow.example.com/', 'WithinWindow', now - 4 * DAY)
    await addHistoryItem(page, 'https://beforeinstall.example.com/', 'BeforeInstall', now - 6 * DAY)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://withinwindow.example.com/')
    expect(urls).toContain('https://beforeinstall.example.com/')
    expect(urls).not.toContain('https://beforeseed.example.com/')
  })

  test('first-run seed falls back to lookback when install time is null', async ({ page }) => {
    const now = Date.now()
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page, { lookback_days: 7, collection_window_hours: 24 })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set((window as any).chrome.storage.local._data)
    })
    await page.waitForFunction(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )

    // Within the 7-day lookback → collected even though no install time exists.
    await addHistoryItem(page, 'https://within.example.com/', 'Within', now - 3 * DAY)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://within.example.com/')
  })

  async function setupWithInstallTime(
    page: import('@playwright/test').Page,
    installTime: number | null,
    overrides: Record<string, unknown>
  ) {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    if (installTime !== null) {
      await page.evaluate((installTime) => {
        ;(window as any).chrome.storage.local._data.rexInstallTimestamp = installTime
      }, installTime)
    }
    await seedConfigAndIdentifier(page, overrides)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set((window as any).chrome.storage.local._data)
    })
    await page.waitForFunction(
      () => (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  }

  async function runCollection(page: import('@playwright/test').Page) {
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)
  }

  test('collect_after_install false: visits after install are not collected', async ({ page }) => {
    const now = Date.now()
    await setupWithInstallTime(page, now - 2 * DAY, {
      lookback_days: 5, collection_window_hours: 24, collect_after_install: false
    })
    await addHistoryItem(page, 'https://beforeinstall.example.com/', 'BeforeInstall', now - 4 * DAY)
    await addHistoryItem(page, 'https://afterinstall.example.com/', 'AfterInstall', now - 1 * DAY)

    await runCollection(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://beforeinstall.example.com/')
    expect(urls).not.toContain('https://afterinstall.example.com/')
  })

  test('collect_after_install absent: visits after install are collected', async ({ page }) => {
    const now = Date.now()
    await setupWithInstallTime(page, now - 2 * DAY, { lookback_days: 5, collection_window_hours: 24 })
    await addHistoryItem(page, 'https://beforeinstall.example.com/', 'BeforeInstall', now - 4 * DAY)
    await addHistoryItem(page, 'https://afterinstall.example.com/', 'AfterInstall', now - 1 * DAY)

    await runCollection(page)

    const urls = await visitUrls(page)
    expect(urls).toContain('https://beforeinstall.example.com/')
    expect(urls).toContain('https://afterinstall.example.com/')
  })

  test('collect_after_install false: cursor already past install collects nothing more', async ({ page }) => {
    const now = Date.now()
    await setupWithInstallTime(page, now - 2 * DAY, {
      lookback_days: 5, collection_window_hours: 24, collect_after_install: false
    })
    const cursor = now - 1 * DAY
    await page.evaluate(async (cursor) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = cursor
      await window.chrome.storage.local.set(data)
    }, cursor)
    await addHistoryItem(page, 'https://afterinstall.example.com/', 'AfterInstall', now - 12 * HOUR)

    await runCollection(page)

    const urls = await visitUrls(page)
    expect(urls).not.toContain('https://afterinstall.example.com/')
    const storedCursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    expect(storedCursor).toBe(cursor)
  })

  test('collect_after_install false: without install time the stored cutoff does not move', async ({ page }) => {
    const now = Date.now()
    await setupWithInstallTime(page, null, {
      lookback_days: 7, collection_window_hours: 24, collect_after_install: false
    })
    await addHistoryItem(page, 'https://within.example.com/', 'Within', now - 3 * DAY)

    await runCollection(page)
    expect(await visitUrls(page)).toContain('https://within.example.com/')
    const firstCutoff = await page.evaluate(
      () => (window as any).chrome.storage.local._data.rexHistoryCollectionCutoff as number
    )
    expect(typeof firstCutoff).toBe('number')

    await addHistoryItem(page, 'https://afterfirstrun.example.com/', 'AfterFirstRun', firstCutoff + 1)
    await page.waitForTimeout(50)
    await page.evaluate(async () => {
      ;(window as any).chrome.storage.local._data.webmunkHistoryStatus.lastCollectionTime = undefined
    })
    await runCollection(page)

    expect(await visitUrls(page)).not.toContain('https://afterfirstrun.example.com/')
    const secondCutoff = await page.evaluate(
      () => (window as any).chrome.storage.local._data.rexHistoryCollectionCutoff as number
    )
    expect(secondCutoff).toBe(firstCutoff)
  })

  async function runCollectionAgain(page: import('@playwright/test').Page) {
    await page.evaluate(async () => {
      ;(window as any).chrome.storage.local._data.webmunkHistoryStatus.lastCollectionTime = undefined
    })
    await runCollection(page)
  }

  test('collect_after_install false: a cursor parked at the cutoff stays there across many wakes', async ({ page }) => {
    const now = Date.now()
    const installTime = now - 2 * DAY
    await setupWithInstallTime(page, installTime, {
      lookback_days: 5, collection_window_hours: 1, collect_after_install: false, collection_max_window_attempts: 2
    })
    await page.evaluate(async (cursor) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = cursor
      await window.chrome.storage.local.set(data)
    }, installTime)
    await addHistoryItem(page, 'https://afterinstall.example.com/', 'AfterInstall', installTime + 30 * 60 * 1000)

    const stuckEvents: unknown[] = []
    const urls: string[] = []
    await runCollection(page)
    for (let wake = 0; wake < 5; wake++) {
      stuckEvents.push(...await page.evaluate(() =>
        ((window as any).__capturedEvents as Record<string, unknown>[])
          .filter((e) => e.event_name === 'rex-history-walk-stuck')
      ))
      urls.push(...await visitUrls(page))
      await runCollectionAgain(page)
    }

    expect(stuckEvents).toEqual([])
    expect(urls).not.toContain('https://afterinstall.example.com/')
    const storedCursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    expect(storedCursor).toBe(installTime)
  })

  test('collect_after_install false: progress reports the cutoff as its target', async ({ page }) => {
    const now = Date.now()
    const installTime = now - 2 * DAY
    await setupWithInstallTime(page, installTime, {
      lookback_days: 5, collection_window_hours: 1, collect_after_install: false, collection_walk_budget_ms: 0
    })
    await addHistoryItem(page, 'https://beforeinstall.example.com/', 'BeforeInstall', now - 4 * DAY)

    await runCollection(page)

    const progress = await page.evaluate(() =>
      ((window as any).__capturedEvents as Record<string, any>[])
        .filter((e) => e.event_name === 'rex-history-collection-progress')
    )
    expect(progress.length).toBe(1)
    expect(progress[0].event_details.target).toBe(installTime)
  })

  test('collect_after_install false: a stored cutoff wins over an install time recorded later', async ({ page }) => {
    await setupWithInstallTime(page, null, {
      lookback_days: 7, collection_window_hours: 24, collect_after_install: false
    })
    await runCollection(page)
    const firstCutoff = await page.evaluate(
      () => (window as any).chrome.storage.local._data.rexHistoryCollectionCutoff as number
    )

    await addHistoryItem(page, 'https://beforeupdate.example.com/', 'BeforeUpdate', firstCutoff + 1)
    await page.waitForTimeout(50)
    await page.evaluate(async () => {
      const data = (window as any).chrome.storage.local._data
      data.rexInstallTimestamp = Date.now()
      await window.chrome.storage.local.set(data)
    })
    await page.waitForTimeout(50)
    await runCollectionAgain(page)

    expect(await visitUrls(page)).not.toContain('https://beforeupdate.example.com/')
  })

  test('heavy window overflow emits a diagnostic and the cursor still advances', async ({ page }) => {
    // More than collection_page_size visits inside a single minute: window
    // splitting bottoms out at the 1-minute floor, so the walk collects the
    // page best-effort, emits rex-history-window-overflow, advances past it,
    // and still completes (never wedges).
    await setupWindowed(page, {
      lookback_days: 1,
      collection_window_hours: 1,
      collection_page_size: 2
    })
    const now = Date.now()
    const minuteStart = now - 30 * 60 * 1000
    // 4 visits inside the same minute (> page size 2).
    for (let i = 0; i < 4; i++) {
      await addHistoryItem(page, `https://hot${i}.example.com/`, `Hot ${i}`, minuteStart + i * 1000)
    }

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const overflow = await page.evaluate(() =>
      ((window as any).__capturedEvents as Record<string, unknown>[])
        .filter((e) => e.event_name === 'rex-history-window-overflow')
    )
    expect(overflow.length).toBeGreaterThanOrEqual(1)
    expect(overflow[0]!.name).toBe('pdk-app-event')

    // The walk must reach now despite the hot minute.
    const cursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    expect(cursor).toBeGreaterThanOrEqual(now - HOUR)
  })

  test('recovers from a worker killed mid-overflow (adversarial MV3 overflow crash)', async ({ page }) => {
    // Simulate the doomsday minute: the previous worker wrote the durable overflow
    // marker, started the uncapped fetch+process, and was KILLED before clearing
    // it (the uncapped batch on a pathological same-timestamp dump exceeds the MV3
    // ~5-min worker lifetime). The cursor is still parked at the poison window's
    // start, so a naive resume would re-hit and re-crash it forever. A cold worker
    // start must instead skip the window, emit a server-visible stuck diagnostic,
    // and clear the marker.
    await setupWindowed(page, { lookback_days: 1, collection_window_hours: 1 })
    const now = Date.now()
    const windowStart = now - 30 * 60 * 1000
    const windowEnd = windowStart + 60 * 1000 // 1-minute floor window

    const result = await page.evaluate(async ({ windowStart, windowEnd }) => {
      const data = (window as any).chrome.storage.local._data
      // Stranded marker + cursor parked at the poison window, as the killed
      // worker would have left them.
      data.webmunkHistoryOverflowMarker = { windowStart, windowEnd, itemCount: 50000, attemptedAt: Date.now() }
      data.webmunkHistoryLastFetch = windowStart
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []

      // Cold worker start.
      await (window as any).__historyPlugin.loadStatus()

      return {
        cursor: data.webmunkHistoryLastFetch as number,
        markerStillPresent: 'webmunkHistoryOverflowMarker' in data,
        stuck: ((window as any).__capturedEvents as Record<string, unknown>[])
          .filter((e) => e.event_name === 'rex-history-overflow-stuck')
      }
    }, { windowStart, windowEnd })

    // Cursor jumped PAST the poison window so the resumed walk won't re-hit it.
    expect(result.cursor).toBe(windowEnd)
    // The marker self-cleared.
    expect(result.markerStillPresent).toBe(false)
    // A server-visible diagnostic fired (this is the signal that survives the crash).
    expect(result.stuck.length).toBe(1)
    expect(result.stuck[0]!.name).toBe('pdk-app-event')
  })

  test('a clean run with no overflow marker does not move the cursor on worker start', async ({ page }) => {
    // Guard against false positives: loadStatus() must NOT skip anything when no
    // overflow marker is present.
    await setupWindowed(page, { lookback_days: 1, collection_window_hours: 1 })
    const now = Date.now()
    const parked = now - 2 * HOUR

    const result = await page.evaluate(async (parked) => {
      const data = (window as any).chrome.storage.local._data
      delete data.webmunkHistoryOverflowMarker
      data.webmunkHistoryLastFetch = parked
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
      await (window as any).__historyPlugin.loadStatus()
      return {
        cursor: data.webmunkHistoryLastFetch as number,
        stuck: ((window as any).__capturedEvents as Record<string, unknown>[])
          .filter((e) => e.event_name === 'rex-history-overflow-stuck').length
      }
    }, parked)

    expect(result.cursor).toBe(parked)
    expect(result.stuck).toBe(0)
  })
})

test.describe('HistoryServiceWorkerModule — Cursor non-advance at same-timestamp boundary', () => {
  /**
   * Reproduces the 1.3.10 field wedge: a timestamp cluster shared by more than
   * `collection_page_size` history items. The old startTime-only walk froze
   * here forever (page never advanced maxVisitTime). The windowed walk handles
   * it structurally: a window returning a full page is split toward the
   * 1-minute floor, and a cluster that still overflows the floor is collected
   * best-effort while the cursor advances past it (window-overflow escape
   * hatch). Either way the cursor moves and a newer visit behind the cluster is
   * collected — which is what this test asserts (mechanism-independent).
   */
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    // Page size of 2 makes a 3-item same-timestamp cluster overflow one page.
    await seedConfigAndIdentifier(page, { collection_page_size: 2 })
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('cursor advances past a same-timestamp cluster larger than the page', async ({ page }) => {
    const boundary = Date.now() - 100_000

    // Pre-seed the durable cursor exactly at the boundary, as a prior cycle
    // would have left it after collecting visits at `boundary`.
    await page.evaluate(async (boundary) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = boundary
      await window.chrome.storage.local.set(data)
    }, boundary)

    // Three items all visited at exactly `boundary` — one page (size 2) cannot
    // hold them, and none advance maxVisitTime since their time == cursor.
    await addHistoryItem(page, 'https://a.example.com', 'A', boundary)
    await addHistoryItem(page, 'https://b.example.com', 'B', boundary)
    await addHistoryItem(page, 'https://c.example.com', 'C', boundary)
    // A genuinely newer visit that sits behind the boundary cluster. A wedged
    // cursor never reaches it; a healed cursor must collect it.
    await addHistoryItem(page, 'https://newer.example.com', 'Newer', boundary + 5_000)

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const cursorAfter = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    // Wedge: cursor stays == boundary. Fixed: it moves past the cluster.
    expect(cursorAfter).toBeGreaterThan(boundary)

    const visitUrls = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[])
          .filter((e) => e.name === 'rex-history-visit')
          .map((e) => e.url as string)
    )
    // The newer visit behind the cluster must be collected once the cursor clears.
    expect(visitUrls).toContain('https://newer.example.com')
  })
})

test.describe('HistoryServiceWorkerModule — Cursor write failure diagnostic', () => {
  /**
   * When chrome.storage.local is full, setLastFetchTime's write silently fails
   * (it only logged the error). A stalled cursor then looks identical to a
   * healthy one from the backend's side: visits stop, no completion event, and
   * nothing says WHY. This makes a quota-stalled participant invisible.
   *
   * Contract: a failed cursor write must (1) not throw — collection must not
   * abort — and (2) emit a privacy-safe rex-history-cursor-write-failed
   * diagnostic so the backend can see the stall and its cause.
   */
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('a failed cursor write emits a diagnostic and does not throw', async ({ page }) => {
    const result = await page.evaluate(async () => {
      ;(window as any).__capturedEvents = []
      // Arm the storage mock to reject writes to the cursor key (simulated quota).
      ;(window as any).chrome.storage.local.__failSetFor = ['webmunkHistoryLastFetch']
      let threw = false
      try {
        await (window as any).__historyPlugin.setLastFetchTime(Date.now())
      } catch {
        threw = true
      }
      ;(window as any).chrome.storage.local.__failSetFor = undefined
      return { threw }
    })

    // (1) The write failure must not propagate — collection must survive it.
    expect(result.threw).toBe(false)

    // (2) A diagnostic must have been emitted so the backend can see the stall.
    const diagnostics = await page.evaluate(
      () =>
        ((window as any).__capturedEvents as Record<string, unknown>[])
          .filter((e) => e.event_name === 'rex-history-cursor-write-failed')
    )
    expect(diagnostics.length).toBeGreaterThanOrEqual(1)
    const d = diagnostics[0]!
    expect(d.name).toBe('pdk-app-event')
    const details = d.event_details as Record<string, unknown>
    expect(typeof details.error_name).toBe('string')
    expect(typeof details.error_message).toBe('string')
    expect(typeof details.attempted_cursor).toBe('number')
  })
})

/**
 * Shared setup for the sub-window walk suites: fresh page, real module,
 * 1h windows and a page size of 4 so a 12-item hour splits into 15-min leaves.
 */
async function setupWalkTest(
  page: import('@playwright/test').Page,
  overrides: Record<string, unknown> = {}
) {
  await page.goto('/test-page.html')
  await waitForModuleSetup(page)
  await seedConfigAndIdentifier(page, {
    collection_window_hours: 1,
    collection_page_size: 4,
    lookback_days: 1,
    ...overrides
  })
  await page.evaluate(async () => {
    await window.chrome.storage.local.set((window as any).chrome.storage.local._data)
  })
  await page.waitForFunction(
    () => (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
    { timeout: 5_000 }
  )
}

/** Seed 12 visits spread across [windowStart, windowStart+1h) and park the cursor. */
async function seedDenseWindow(page: import('@playwright/test').Page, windowStart: number) {
  for (let i = 0; i < 12; i++) {
    await addHistoryItem(page, `https://site${i}.example.com/`, `Site ${i}`, windowStart + i * 5 * 60 * 1000)
  }
  await page.evaluate(async (windowStart) => {
    const data = (window as any).chrome.storage.local._data
    data.webmunkHistoryLastFetch = windowStart
    await window.chrome.storage.local.set(data)
    ;(window as any).__capturedEvents = []
  }, windowStart)
}

test.describe('HistoryServiceWorkerModule — Sub-window cursor persistence', () => {
  /**
   * Field defect: the
   * cursor persisted only when a whole window closed and the first window per
   * wake was exempt from the budget, so a window too heavy to finish inside
   * one MV3 worker lifetime was retried from scratch every wake forever,
   * re-uploading its partial work each time.
   * The walk must instead persist each fully-closed sub-window and yield at
   * the deadline between sub-windows, so any resume point is at worst one
   * leaf behind.
   */
  const HOUR = 60 * 60 * 1000

  test('a zero-budget wake yields mid-window at a sub-window boundary', async ({ page }) => {
    await setupWalkTest(page, { collection_walk_budget_ms: 0 })
    const now = Date.now()
    const windowStart = now - 2 * HOUR
    const windowEnd = windowStart + HOUR
    await seedDenseWindow(page, windowStart)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const cursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    // Pre-fix behavior: the first window is atomic and budget-exempt, so the
    // cursor lands exactly at windowEnd. The yield must stop strictly inside.
    expect(cursor).toBeGreaterThan(windowStart)
    expect(cursor).toBeLessThan(windowEnd)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    // Premise: collection actually ran and processed the first leaf.
    expect(events.filter((e) => e.name === 'rex-history-visit').length).toBeGreaterThan(0)
    // A partial window is progress, not completion.
    expect(events.filter((e) => e.event_name === 'rex-history-collection-progress').length).toBe(1)
    expect(events.filter((e) => e.event_name === 'rex-history-collection-complete').length).toBe(0)
  })

  test('closing a split window persists sub-window boundaries as it goes', async ({ page }) => {
    await setupWalkTest(page) // default 20s budget: the window closes in one wake
    const now = Date.now()
    const windowStart = now - 2 * HOUR
    const windowEnd = windowStart + HOUR
    await seedDenseWindow(page, windowStart)

    // Spy on cursor writes through the same API the module uses. The durable
    // artifact of this fix IS the interior write: a worker killed mid-window
    // resumes from the last one instead of re-walking the whole window.
    await page.evaluate(() => {
      const store = (window as any).chrome.storage.local
      const orig = store.set.bind(store)
      ;(window as any).__cursorWrites = []
      store.set = (items: Record<string, unknown>) => {
        if (items && 'webmunkHistoryLastFetch' in items) {
          ;(window as any).__cursorWrites.push(items.webmunkHistoryLastFetch)
        }
        return orig(items)
      }
    })

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const writes = await page.evaluate(() => (window as any).__cursorWrites as number[])
    const interior = writes.filter((w) => w > windowStart && w < windowEnd)
    // Pre-fix behavior wrote only whole-window boundaries, so this was empty.
    expect(interior.length).toBeGreaterThan(0)
  })

  test('a resumed walk collects each visit exactly once', async ({ page }) => {
    await setupWalkTest(page, { collection_walk_budget_ms: 0 })
    const now = Date.now()
    const windowStart = now - 2 * HOUR
    await seedDenseWindow(page, windowStart)

    // Zero budget forces one sub-window unit per wake; fire wakes until the
    // walk reports completion. Guards both halves of the half-open contract:
    // nothing double-collected at resume boundaries, nothing dropped.
    for (let i = 0; i < 20; i++) {
      await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
      await waitForCollectionComplete(page)
      const done = await page.evaluate(() =>
        ((window as any).__capturedEvents as Record<string, unknown>[])
          .some((e) => e.event_name === 'rex-history-collection-complete'))
      if (done) break
    }

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    // Premise: the walk actually finished within the wake allowance.
    expect(events.filter((e) => e.event_name === 'rex-history-collection-complete').length).toBeGreaterThan(0)
    const urls = events.filter((e) => e.name === 'rex-history-visit').map((e) => e.url as string)
    expect(urls.length).toBe(12)
    expect(new Set(urls).size).toBe(12)
  })
})

test.describe('HistoryServiceWorkerModule — Stuck-window skip', () => {
  /**
   * Defense in depth behind sub-window persistence: a wake that starts at the
   * same cursor as the previous wake means that wake persisted nothing (killed
   * before closing even one leaf). Past collection_max_window_attempts
   * consecutive same-cursor starts, the walk skips one window — bounded loss,
   * reported via rex-history-walk-stuck — instead of wedging forever, which in
   * the field cost every visit from the wedge point onward.
   */
  const HOUR = 60 * 60 * 1000
  const parkedOffset = 3 * HOUR

  async function seedStuckScenario(page: import('@playwright/test').Page, attempts: number, attemptCursorOffset = 0) {
    const now = Date.now()
    const parked = now - parkedOffset
    // One visit inside the first window at the parked cursor, one in the next.
    await addHistoryItem(page, 'https://poison.example.com/', 'Poison', parked + 10 * 60 * 1000)
    await addHistoryItem(page, 'https://healthy.example.com/', 'Healthy', parked + 90 * 60 * 1000)
    await page.evaluate(async ({ parked, attempts, attemptCursorOffset }) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = parked
      data.webmunkHistoryWalkAttempt = {
        cursor: parked + attemptCursorOffset,
        attempts,
        firstAttemptAt: parked
      }
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
    }, { parked, attempts, attemptCursorOffset })
    return parked
  }

  test('after max same-cursor attempts the walk skips one window and reports it', async ({ page }) => {
    await setupWalkTest(page)
    const parked = await seedStuckScenario(page, 5)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    const stuck = events.filter((e) => e.event_name === 'rex-history-walk-stuck')
    expect(stuck.length).toBe(1)
    expect(stuck[0]!.name).toBe('pdk-app-event')
    expect((stuck[0]!.event_details as Record<string, unknown>).skipped_to).toBe(parked + HOUR)

    const urls = events.filter((e) => e.name === 'rex-history-visit').map((e) => e.url as string)
    // The skipped window's visit is the bounded loss; the walk continued past it.
    expect(urls).not.toContain('https://poison.example.com/')
    expect(urls).toContain('https://healthy.example.com/')
  })

  test('below the attempt limit nothing is skipped and the counter increments', async ({ page }) => {
    await setupWalkTest(page)
    const parked = await seedStuckScenario(page, 2)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    expect(events.filter((e) => e.event_name === 'rex-history-walk-stuck').length).toBe(0)
    const urls = events.filter((e) => e.name === 'rex-history-visit').map((e) => e.url as string)
    expect(urls).toContain('https://poison.example.com/')
    expect(urls).toContain('https://healthy.example.com/')

    const record = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryWalkAttempt as { cursor: number; attempts: number }
    )
    expect(record.attempts).toBe(3)
    expect(record.cursor).toBe(parked)
  })

  test('a wake starting at a new cursor resets the attempt counter', async ({ page }) => {
    await setupWalkTest(page)
    const parked = await seedStuckScenario(page, 4, -HOUR) // record points at a DIFFERENT cursor

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    expect(events.filter((e) => e.event_name === 'rex-history-walk-stuck').length).toBe(0)
    const record = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryWalkAttempt as { cursor: number; attempts: number }
    )
    expect(record.attempts).toBe(1)
    expect(record.cursor).toBe(parked)
  })
})

test.describe('HistoryServiceWorkerModule — Collection error leaves the cursor alone', () => {
  /**
   * The catch in collectHistory wrote the cursor to Date.now() on any error.
   * Since the windowed walk, that key IS the cursor ("everything before it is
   * collected"), so one transient error silently discarded the entire
   * unwalked range. An error must leave the cursor at the last durable
   * position and surface server-side instead — errors previously reached
   * only the participant's console.
   */
  const HOUR = 60 * 60 * 1000

  test('a thrown search error keeps the cursor parked and emits rex-history-collection-error', async ({ page }) => {
    await setupWalkTest(page)
    const now = Date.now()
    const parked = now - 3 * HOUR

    await page.evaluate(async (parked) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = parked
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
      ;(window as any).chrome.history.search = () => { throw new Error('SEARCH_BROKEN') }
    }, parked)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })

    // The diagnostic is the completion signal on the error path (the cycle
    // never reaches lastCollectionTime), and it doubles as the premise check:
    // it proves the error path actually ran, so the cursor assertion below
    // cannot pass vacuously.
    await page.waitForFunction(
      () => ((window as any).__capturedEvents as Record<string, unknown>[])
        .some((e) => e.event_name === 'rex-history-collection-error'),
      { timeout: 10_000 }
    )

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    const errs = events.filter((e) => e.event_name === 'rex-history-collection-error')
    expect(errs.length).toBe(1)
    expect((errs[0]!.event_details as Record<string, unknown>).error_message).toBe('SEARCH_BROKEN')

    const cursor = await page.evaluate(
      () => (window as any).chrome.storage.local._data.webmunkHistoryLastFetch as number
    )
    // Pre-fix behavior: cursor jumped to ~now, silently skipping 3 hours.
    expect(cursor).toBe(parked)
  })
})

test.describe('HistoryServiceWorkerModule — Per-walk visit cache', () => {
  /**
   * Field defect: a self-refreshing page with hundreds of thousands of visits
   * on one URL caused seconds of lag on every page load.
   *
   * chrome.history.getVisits takes no time range — it returns every visit a URL
   * has ever had — and the windowed walk calls it once per URL per window, then
   * discards the visits outside that window. A URL present in every window is
   * therefore materialised in full once per window, and one such call costs
   * 1.3-1.5s inside the service worker. The walk spent its entire wall-clock
   * budget refetching the same two URLs.
   *
   * A URL's visit list is identical for every window in one walk, so fetch it
   * once per walk and serve each window from that. Emission is unchanged: the
   * per-window filter still decides what is emitted and when.
   */
  const HOUR = 60 * 60 * 1000
  const REPEATED_URL = 'https://dashboard.example.com/'

  /** Install a counting wrapper around getVisits, keyed by URL. */
  async function countGetVisits(page: import('@playwright/test').Page) {
    await page.evaluate(() => {
      const history = (window as any).chrome.history
      const original = history.getVisits.bind(history)
      ;(window as any).__getVisitsCalls = []
      history.getVisits = async ({ url }: { url: string }) => {
        ;(window as any).__getVisitsCalls.push(url)
        return original({ url })
      }
    })
  }

  async function callsFor(page: import('@playwright/test').Page, url: string) {
    const calls = await page.evaluate(() => (window as any).__getVisitsCalls as string[])
    return calls.filter((u) => u === url).length
  }

  /** One URL visited once per hour across `hours` consecutive windows. */
  async function seedRepeatedUrl(
    page: import('@playwright/test').Page,
    firstVisit: number,
    hours: number
  ) {
    await page.evaluate(({ url, firstVisit, hours, HOUR }) => {
      const visits = []
      for (let i = 0; i < hours; i++) {
        visits.push({ visitId: String(100 + i), visitTime: firstVisit + i * HOUR, transition: 'link' })
      }
      ;(window as any).chrome.history._items.push({
        id: 'repeated-item',
        url,
        title: 'Dashboard',
        lastVisitTime: firstVisit + (hours - 1) * HOUR,
        visitCount: hours,
        typedCount: 0,
        _visits: visits
      })
    }, { url: REPEATED_URL, firstVisit, hours, HOUR })
  }

  test('a URL spanning several windows is fetched once for the whole walk', async ({ page }) => {
    await setupWalkTest(page)
    const now = Date.now()
    const parked = now - 4 * HOUR
    // A visit in each of the first three windows the walk will cross.
    await seedRepeatedUrl(page, parked + 60_000, 3)

    await page.evaluate(async (parked) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = parked
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
    }, parked)
    await countGetVisits(page)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    // Premise: the walk actually crossed all three windows and emitted every
    // visit. Without this the call-count assertion could pass by collecting
    // nothing at all.
    expect(events.filter((e) => e.event_name === 'rex-history-collection-complete').length).toBe(1)
    const emitted = events.filter((e) => e.name === 'rex-history-visit' && e.url === REPEATED_URL)
    expect(emitted.length).toBe(3)
    expect(new Set(emitted.map((e) => e.visit_id)).size).toBe(3)

    // Pre-fix behavior: one call per window the URL appears in, so 3.
    expect(await callsFor(page, REPEATED_URL)).toBe(1)
  })

  test('a later wake sees visits added after the previous wake cached the URL', async ({ page }) => {
    await setupWalkTest(page)
    const now = Date.now()
    const parked = now - 4 * HOUR
    await seedRepeatedUrl(page, parked + 60_000, 2)

    await page.evaluate(async (parked) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = parked
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
    }, parked)

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    // The cache must not outlive the walk: a visit recorded afterwards has to
    // be collected by the next wake, not masked by a stale cached array.
    await page.evaluate(({ url, when }) => {
      const item = (window as any).chrome.history._items.find((i: any) => i.url === url)
      item._visits.push({ visitId: '999', visitTime: when, transition: 'link' })
      item.lastVisitTime = when
      item.visitCount = item._visits.length
      ;(window as any).__capturedEvents = []
    }, { url: REPEATED_URL, when: Date.now() })

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    const emitted = events.filter((e) => e.name === 'rex-history-visit' && e.url === REPEATED_URL)
    expect(emitted.map((e) => e.visit_id)).toContain('999')
  })
})

test.describe('HistoryServiceWorkerModule — Visits-per-URL ceiling', () => {
  /**
   * A self-refreshing page can hold hundreds of thousands of visits on one URL
   * (hundreds of thousands in one field case). Enumerating them costs seconds per
   * fetch and hours of upload queue, and carries no information beyond "the page
   * was open". Above a configured ceiling the walk stops enumerating and emits
   * one aggregate record per window instead.
   *
   * Choosing the value is a research decision, so the ceiling is unset by
   * default and warn-only mode reports what it would do without doing it.
   */
  const HOUR = 60 * 60 * 1000
  const BUSY = 'https://dashboard.example.com/'

  /** One URL whose visitCount reports far more visits than it really has. */
  async function seedBusyUrl(page: import('@playwright/test').Page, windowStart: number, visitCount: number) {
    await page.evaluate(({ url, windowStart, visitCount }) => {
      ;(window as any).chrome.history._items.push({
        id: 'busy-item',
        url,
        title: 'Dashboard',
        lastVisitTime: windowStart + 60_000,
        visitCount,
        typedCount: 0,
        _visits: [
          { visitId: '900', visitTime: windowStart + 60_000, transition: 'link' },
          { visitId: '901', visitTime: windowStart + 120_000, transition: 'link' }
        ]
      })
    }, { url: BUSY, windowStart, visitCount })

    await page.evaluate(async (windowStart) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = windowStart
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
    }, windowStart)
  }

  async function collect(page: import('@playwright/test').Page, overrides: Record<string, unknown>) {
    await setupWalkTest(page, overrides)
    const windowStart = Date.now() - 2 * HOUR
    await seedBusyUrl(page, windowStart, 440_000)

    let lookups = 0
    await page.exposeFunction('__countLookup', () => { lookups++ })
    await page.evaluate(() => {
      const history = (window as any).chrome.history
      const original = history.getVisits.bind(history)
      history.getVisits = async (details: { url: string }) => {
        await (window as any).__countLookup()
        return original(details)
      }
    })

    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    return {
      visits: events.filter((e) => e.name === 'rex-history-visit' && e.url === BUSY),
      aggregates: events.filter((e) => e.name === 'rex-history-visit-aggregate'),
      warnings: events.filter((e) => e.event_name === 'rex-history-visit-ceiling-exceeded'),
      lookups
    }
  }

  test('no ceiling configured collects every visit, as before', async ({ page }) => {
    const result = await collect(page, {})

    // Premise for both tests below: this URL is collected normally by default,
    // so an aggregate later is the ceiling acting and not some other refusal.
    expect(result.visits.length).toBe(2)
    expect(result.aggregates.length).toBe(0)
    expect(result.warnings.length).toBe(0)
  })

  test('above the ceiling, one aggregate replaces the visits and no lookup happens', async ({ page }) => {
    const result = await collect(page, { max_visits_per_url: 1000 })

    expect(result.visits.length).toBe(0)
    expect(result.aggregates.length).toBe(1)
    // The ceiling exists to avoid the fetch, so it has to gate ahead of it.
    expect(result.lookups).toBe(0)

    const aggregate = result.aggregates[0]!
    expect(aggregate.url).toBe(BUSY)
    expect(aggregate.recorded_url).toBe(BUSY)
    expect(Object.keys(aggregate)).not.toContain('filtered')
    expect(Object.keys(aggregate)).not.toContain('allowed_by_list')
    expect(aggregate.visit_count).toBe(440_000)
    expect(typeof aggregate.window_start).toBe('number')
    expect(typeof aggregate.window_end).toBe('number')
  })

  test('warn-only reports the URL and still collects it in full', async ({ page }) => {
    const result = await collect(page, { max_visits_per_url: 1000, max_visits_per_url_warn_only: true })

    // The whole point: data is identical to the no-ceiling case.
    expect(result.visits.length).toBe(2)
    expect(result.aggregates.length).toBe(0)
    expect(result.warnings.length).toBeGreaterThan(0)

    const details = result.warnings[0]!.event_details as Record<string, unknown>
    expect(details.recorded_url).toBe(BUSY)
    expect(details.visit_count).toBe(440_000)
    expect(details.ceiling).toBe(1000)
  })
})

test.describe('HistoryServiceWorkerModule — triggerHistoryCollection eagerness', () => {
  /**
   * Eager mode re-arms an immediate continuation alarm so a backfill runs
   * back to back; it exists for offboarding, where the participant is waiting
   * on a spinner. The host extension's every-minute tick sends the same
   * message, so a routine tick ran the walk back to back all day instead of
   * one bounded walk per minute — the participant-visible half of that
   * stall.
   *
   * The message keeps its eager default so every existing caller is unchanged;
   * a periodic caller asks for the gentle walk explicitly.
   */
  const HOUR = 60 * 60 * 1000

  async function parkCursorFarBack(page: import('@playwright/test').Page) {
    await page.evaluate(async (parked) => {
      const data = (window as any).chrome.storage.local._data
      data.webmunkHistoryLastFetch = parked
      await window.chrome.storage.local.set(data)
      ;(window as any).__capturedEvents = []
    }, Date.now() - 6 * HOUR)
  }

  async function eagerAlarmArmed(page: import('@playwright/test').Page) {
    return page.evaluate(
      () => 'rex-history-collection-eager' in (window as any).chrome.alarms._alarms
    )
  }

  test('the message stays eager by default, re-arming the continuation alarm', async ({ page }) => {
    await setupWalkTest(page, { collection_walk_budget_ms: 0 })
    await parkCursorFarBack(page)

    await page.evaluate(() => (window as any).__historyReply({ messageType: 'triggerHistoryCollection' }))
    await waitForCollectionComplete(page)

    // Premise: the budget ran out before catching up, which is the only state
    // in which eagerness is observable at all.
    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    expect(events.filter((e) => e.event_name === 'rex-history-collection-progress').length).toBe(1)
    expect(await eagerAlarmArmed(page)).toBe(true)
  })

  test('eager:false yields to the next scheduled wake instead', async ({ page }) => {
    await setupWalkTest(page, { collection_walk_budget_ms: 0 })
    await parkCursorFarBack(page)

    await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'triggerHistoryCollection', eager: false })
    )
    await waitForCollectionComplete(page)

    const events = await page.evaluate(
      () => (window as any).__capturedEvents as Record<string, unknown>[]
    )
    // Same premise: the walk yielded partway, so the only difference between
    // the two tests is what happens next.
    expect(events.filter((e) => e.event_name === 'rex-history-collection-progress').length).toBe(1)
    expect(await eagerAlarmArmed(page)).toBe(false)
  })
})

test.describe('HistoryServiceWorkerModule — No tab linkage', () => {
  test('a visit record carries no rex-page-events tab fields', async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)

    const visitTime = Date.now() - 500
    const url = 'https://untabbed.example/article'
    await addHistoryItem(page, url, 'Untabbed', visitTime)
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    const visit = await page.evaluate(() => {
      const events = (window as any).__capturedEvents as Record<string, unknown>[]
      return events.find((e) => e.name === 'rex-history-visit' && String(e.url).includes('untabbed.example'))
    })
    expect(visit).toBeDefined()
    expect(visit).not.toHaveProperty('tab_id')
    expect(visit).not.toHaveProperty('window_id')
    expect(visit).not.toHaveProperty('session_id')
    expect(visit).not.toHaveProperty('page_events_url_shown_at')
  })
})

test.describe('HistoryServiceWorkerModule — resetHistoryCollection', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/test-page.html')
    await waitForModuleSetup(page)
    await seedConfigAndIdentifier(page)
    await page.evaluate(async () => {
      await window.chrome.storage.local.set(
        (window as any).chrome.storage.local._data
      )
    })
    await page.waitForFunction(
      () =>
        (window as any).chrome.storage.local._data.webmunkHistoryStatus?.configSource === 'server',
      { timeout: 5_000 }
    )
  })

  test('reset waits out an in-flight collection instead of silently skipping', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com/waited', 'Waited', now - 1000)

    // Simulate a collection in flight, then release it shortly after.
    await page.evaluate(() => {
      const plugin = (window as any).__historyPlugin
      plugin.status.isCollecting = true
      setTimeout(() => { plugin.status.isCollecting = false }, 700)
    })

    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    const reset = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'resetHistoryCollection' })
    )
    expect(reset.outcome).toBe('success')

    const events = await page.evaluate(
      () => ((window as any).__capturedEvents as Record<string, unknown>[]).filter((e) => e.name === 'rex-history-visit')
    )
    expect(events.length).toBe(1)
  })

  test('reset rewinds the walk cursor so already-collected visits are re-emitted', async ({ page }) => {
    const now = Date.now()
    await addHistoryItem(page, 'https://www.example.com/revisit', 'Revisit', now - 1000)

    // First pass collects the visit and advances the cursor to "now".
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    await page.evaluate(() => { window.triggerAlarm('rex-history-collection') })
    await waitForCollectionComplete(page)

    let events = await page.evaluate(
      () => ((window as any).__capturedEvents as Record<string, unknown>[]).filter((e) => e.name === 'rex-history-visit')
    )
    expect(events.length).toBe(1)

    // A second ordinary trigger finds nothing new: the cursor has passed the visit.
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    const trigger = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'triggerHistoryCollection' })
    )
    expect(trigger.outcome).toBe('success')
    events = await page.evaluate(
      () => ((window as any).__capturedEvents as Record<string, unknown>[]).filter((e) => e.name === 'rex-history-visit')
    )
    expect(events.length).toBe(0)

    // Reset rewinds the cursor and re-collects the same visit.
    await page.evaluate(() => { (window as any).__capturedEvents = [] })
    const reset = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'resetHistoryCollection' })
    )
    expect(reset.outcome).toBe('success')
    events = await page.evaluate(
      () => ((window as any).__capturedEvents as Record<string, unknown>[]).filter((e) => e.name === 'rex-history-visit')
    )
    expect(events.length).toBe(1)

    // The items counter restarts at zero on reset instead of accumulating.
    const status = await page.evaluate(
      () => (window as any).__historyReply({ messageType: 'getHistoryStatus' })
    )
    expect(status.status.itemsCollected).toBe(1)
  })

  for (const collectAfterInstall of [true, false]) {
    test(`repeated resets each re-emit the first window and are not counted as a stuck walk (collect_after_install ${collectAfterInstall})`, async ({ page }) => {
      const lookbackDays = 7
      const installTime = Date.now() - 60_000
      const seed = installTime - lookbackDays * 24 * 60 * 60 * 1000

      await page.evaluate((installTime) => {
        ;(window as any).chrome.storage.local._data.rexInstallTimestamp = installTime
      }, installTime)
      await seedConfigAndIdentifier(page, { lookback_days: lookbackDays, collect_after_install: collectAfterInstall })
      await page.evaluate(async () => {
        await window.chrome.storage.local.set(
          (window as any).chrome.storage.local._data
        )
      })
      await page.waitForFunction(
        (collectAfterInstall) =>
          (window as any).chrome.storage.local._data.webmunkHistoryStatus?.effectiveConfig?.collect_after_install === collectAfterInstall,
        collectAfterInstall,
        { timeout: 5_000 }
      )

      // One visit inside the first window after the first-run seed.
      await addHistoryItem(page, 'https://www.example.com/first-window', 'First window', seed + 60_000)

      const visitsPerReset: number[] = []
      const stuckPerReset: number[] = []

      for (let i = 0; i < 7; i++) {
        await page.evaluate(() => { (window as any).__capturedEvents = [] })
        const reset = await page.evaluate(
          () => (window as any).__historyReply({ messageType: 'resetHistoryCollection' })
        )
        expect(reset.outcome).toBe('success')

        const counts = await page.evaluate(() => {
          const events = (window as any).__capturedEvents as Record<string, unknown>[]
          return {
            visits: events.filter((e) => e.name === 'rex-history-visit').length,
            stuck: events.filter((e) => e.event_name === 'rex-history-walk-stuck').length
          }
        })
        visitsPerReset.push(counts.visits)
        stuckPerReset.push(counts.stuck)
      }

      expect(stuckPerReset).toEqual([0, 0, 0, 0, 0, 0, 0])
      expect(visitsPerReset).toEqual([1, 1, 1, 1, 1, 1, 1])
    })
  }
})
