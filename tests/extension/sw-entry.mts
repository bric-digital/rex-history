/**
 * Service worker entry point for the Playwright Option-C test extension.
 *
 * Loads the real HistoryServiceWorkerModule (via side-effect import) and wires up
 * rex-core's message handler so Playwright tests can trigger collection via
 * chrome.runtime.sendMessage rather than waiting for the real alarm to fire.
 *
 * Also exposes __testSendMessage on globalThis so tests can route messages from
 * within the service worker evaluation context.
 */
import rexCorePlugin, { registerREXModule, REXServiceWorkerModule } from '@bric/rex-core/service-worker'
import type { REXMessage, REXMessageResponse, REXPersistentEventMessage } from '@bric/rex-core/types'
import historyPlugin, { setCategoryLookup } from '../../src/service-worker.mjs'  // side-effect: registerREXModule(plugin) + setup()
import listsPlugin, { listsLoaded } from '@bric/rex-lists/service-worker'  // side-effect: loads the lists section of configuration
import { matchDomainAgainstList } from '@bric/rex-lists'

setCategoryLookup(matchDomainAgainstList, listsLoaded)

// Enable message routing (the minimum subset of rexCorePlugin.setup() needed for tests).
// This lets chrome.runtime.sendMessage calls from extension pages reach the history module.
chrome.runtime.onMessage.addListener(rexCorePlugin.handleMessage)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any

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
 * Tests reset the array with:
 *   await sw.evaluate(() => { self.__capturedEvents = [] })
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

g.__capturedEvents = []
g.__capturedMessages = []
g.__historyPlugin = historyPlugin
g.__listsPlugin = listsPlugin
g.__updateConfiguration = rexCorePlugin.updateConfiguration
registerREXModule(new EventCaptureModule())

/**
 * Route a message through rex-core from within the service worker context.
 * Useful for Playwright's serviceWorker.evaluate() calls.
 *
 * Usage in tests:
 *   const result = await sw.evaluate(async () =>
 *     await self.__testSendMessage({ messageType: 'getHistoryStatus' })
 *   )
 */
g.__testSendMessage = (message: REXMessage): Promise<REXMessageResponse[]> =>
  new Promise((resolve) => {
    rexCorePlugin.handleMessage(message, null, resolve)
  })

// The rex-history entry of the reply to a message.
g.__historyReply = (message: REXMessage): Promise<REXMessageResponse | undefined> =>
  g.__testSendMessage(message).then((responses: REXMessageResponse[]) =>
    responses.find((response) => response.handler === 'rex-history'))
