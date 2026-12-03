/**
 * Test shim for webmunk-history service worker module.
 *
 * Loads the real HistoryServiceWorkerModule and registers an EventCaptureModule
 * alongside it, so Playwright tests can assert on dispatched history events.
 *
 * Load tests/src/build/test-shim.bundle.js in the test page AFTER the
 * chrome mock has been defined on window.
 */
import rexCorePlugin, { registerREXModule, REXServiceWorkerModule } from '@bric/rex-core/service-worker'
import type { REXMessage, REXMessageResponse, REXPersistentEventMessage } from '@bric/rex-core/types'
import * as listUtils from '@bric/rex-lists'
import historyPlugin, { setCategoryLookup, setTopDomainsWriter } from '../../src/service-worker.mjs'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any

// Set up event capture arrays. Populated by captureEvent.
// Tests reset this with: page.evaluate(() => { window.__capturedEvents = [] })
g.__capturedEvents = []
g.__capturedMessages = []

/**
 * Records each persistEvent message in __capturedMessages, and in
 * __capturedEvents as the flat record a storage module builds from it:
 * name, date (milliseconds) and the payload fields.
 */
function captureEvent(message: REXPersistentEventMessage): void {
  const messages = g.__capturedMessages
  if (Array.isArray(messages)) {
    messages.push(message)
  }

  const events = g.__capturedEvents
  if (Array.isArray(events)) {
    events.push({ name: message.name, date: message.when.timestamp(), ...message.payload })
  }
}

/**
 * Captures all events dispatched by the history module for test assertions.
 */
class EventCaptureModule extends REXServiceWorkerModule {
  moduleName(): string { return 'EventCapture' }
  override setup(): void { /* intentional no-op */ }
  override handleMessage(message: REXMessage, _sender: unknown, _sendResponse: (r: unknown) => void): boolean {
    if (message.messageType === 'persistEvent') {
      captureEvent(message as REXPersistentEventMessage)
    }

    return false
  }
}

registerREXModule(new EventCaptureModule())

// Expose the plugin instance so tests can call methods directly if needed.
g.__historyPlugin = historyPlugin

// Expose listUtils so tests can populate the list database for filtering/categorisation tests.
g.__listUtils = listUtils

// The host extension calls these to turn on category tagging and the top
// domains list. Tests call them to act as that host; a test that does not
// runs with neither.
g.__setCategoryLookup = setCategoryLookup
g.__setTopDomainsWriter = setTopDomainsWriter

// Expose a helper that routes a message through rex-core's module dispatch, matching
// the real extension behaviour (the history module registers with rex-core, not
// chrome.runtime.onMessage directly).
//
// Usage in tests:
//   const response = await page.evaluate(() => window.__sendMessage({ messageType: 'getHistoryStatus' }))
g.__sendMessage = (message: REXMessage): Promise<REXMessageResponse[]> => {
  return new Promise((resolve) => {
    rexCorePlugin.handleMessage(message, null, resolve)
  })
}

// The rex-history entry of the reply to a message.
g.__historyReply = (message: REXMessage): Promise<REXMessageResponse | undefined> => {
  return g.__sendMessage(message).then((responses: REXMessageResponse[]) => {
    return responses.find((response) => response.handler === 'rex-history')
  })
}

// Signal that the shim has finished loading (module setup() may still be in-flight).
// Tests should also wait for webmunkHistoryStatus to appear in storage, which signals
// that setup() has completed (setup() always calls saveStatus() at least once).
g.__historyShimLoaded = true
