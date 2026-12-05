/**
 * getOldestHistoryAge against real Chrome history.
 *
 * Chrome cannot record a visit in the past, so the 30-day-old visit is written into the
 * profile's History database while the browser is closed, then the browser is opened again.
 */

import { test, expect, chromium, type BrowserContext, type Worker } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import path from 'path'
import os from 'os'
import fs from 'fs'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const extensionPath = path.join(__dirname, '../extension')

const DAY_MS = 24 * 60 * 60 * 1000

const DAY_SECONDS = 24 * 60 * 60

// Chrome stores times as microseconds since 1601-01-01.
const CHROME_EPOCH_OFFSET_MS = 11644473600000

function chromeTime(epochMs: number): bigint {
  return (BigInt(epochMs) + BigInt(CHROME_EPOCH_OFFSET_MS)) * 1000n
}

async function openBrowser(userDataDir: string): Promise<{ context: BrowserContext; serviceWorker: Worker }> {
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  })

  const serviceWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 30_000 })

  return { context, serviceWorker }
}

async function visitPages(context: BrowserContext, urls: string[]): Promise<void> {
  const page = await context.newPage()

  await page.route('https://oldest-age.example/**', (route) => route.fulfill({ body: '<title>Test page</title>', contentType: 'text/html' }))

  for (const url of urls) {
    await page.goto(url)
  }

  await page.close()
}

async function waitForHistory(serviceWorker: Worker, count: number): Promise<void> {
  await expect.poll(() => serviceWorker.evaluate(() => chrome.history.search({ text: '', startTime: 0 }).then((items) => items.length)), { timeout: 10_000 }).toBe(count)
}

function addPastVisit(userDataDir: string, url: string, visitTimeMs: number): void {
  const database = new DatabaseSync(path.join(userDataDir, 'Default', 'History'))

  database.prepare('INSERT INTO visits (url, visit_time, from_visit, transition, segment_id, visit_duration) SELECT id, ?, 0, 805306368, 0, 0 FROM urls WHERE url = ?').run(chromeTime(visitTimeMs), url)

  database.close()
}

function oldestHistoryAge(serviceWorker: Worker): Promise<{ ageSeconds: number | null }> {
  return serviceWorker.evaluate(() => (self as any).__testSendMessage({ messageType: 'getOldestHistoryAge' })) // eslint-disable-line @typescript-eslint/no-explicit-any
}

test.describe('getOldestHistoryAge with real Chrome history', () => {
  let context: BrowserContext | undefined
  let userDataDir: string

  test.beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-history-age-'))
  })

  test.afterEach(async () => {
    await context?.close()
    context = undefined
  })

  test('an address visited 30 days ago and again today reports an age of at least 30 days', async () => {
    const revisited = 'https://oldest-age.example/revisited'

    let browser = await openBrowser(userDataDir)

    await visitPages(browser.context, [revisited, 'https://oldest-age.example/today'])
    await waitForHistory(browser.serviceWorker, 2)
    await browser.context.close()

    addPastVisit(userDataDir, revisited, Date.now() - 30 * DAY_MS)

    browser = await openBrowser(userDataDir)
    context = browser.context

    const response = await oldestHistoryAge(browser.serviceWorker)

    expect(response.ageSeconds).not.toBeNull()
    expect(response.ageSeconds).toBeGreaterThanOrEqual(30 * DAY_SECONDS)
  })

  test('history entirely within the last day reports an age under one day', async () => {
    const browser = await openBrowser(userDataDir)
    context = browser.context

    await visitPages(browser.context, ['https://oldest-age.example/first', 'https://oldest-age.example/second'])
    await waitForHistory(browser.serviceWorker, 2)

    const response = await oldestHistoryAge(browser.serviceWorker)

    expect(response.ageSeconds).not.toBeNull()
    expect(response.ageSeconds).toBeLessThan(DAY_SECONDS)
  })
})
