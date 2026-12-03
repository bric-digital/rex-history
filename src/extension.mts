import $ from 'jquery'
import { REXExtensionModule, registerREXModule } from '@bric/rex-core/extension'
import type {
  REXMessageResponse,
  REXUIDefinition,
  REXWaitForConfigurationMessage,
  REXWaitForConfigurationMessageResponse
} from '@bric/rex-core/types'
import type { REXHistoryStatusMessageResponse } from './service-worker.mjs'

function successfulReply<T extends REXMessageResponse>(responses: REXMessageResponse[] | undefined, messageType: string): T | undefined {
  const reply = responses?.find((response) => response.messageType === messageType && response.outcome === 'success')

  return reply as T | undefined
}

/**
 * History module extension - provides status UI for history collection
 */
class HistoryExtensionModule extends REXExtensionModule {
  constructor() {
    super()
  }

  setup() {
    console.log('[rex-history/extension] History extension module loaded')
  }

  activateInterface(uiDefinition: REXUIDefinition): boolean {
    if (uiDefinition.identifier === 'history-status') {
      this.setupHistoryStatusUI()
      return true
    }

    return false
  }

  setupHistoryStatusUI() {
    // Load collection status
    this.refreshStatus()

    // Set up manual trigger button
    $('#history-trigger-collection').off('click')
    $('#history-trigger-collection').on('click', () => {
      $('#history-trigger-collection').prop('disabled', true)
      $('#history-trigger-collection').text('Collecting...')

      chrome.runtime.sendMessage({
        messageType: 'triggerHistoryCollection'
      }).then(() => {
        $('#history-trigger-collection').prop('disabled', false)
        $('#history-trigger-collection').text('Collect Now')
        this.refreshStatus()
      }).catch((error) => {
        console.error('Failed to trigger history collection:', error)
        $('#history-trigger-collection').prop('disabled', false)
        $('#history-trigger-collection').text('Collect Now')
        alert('Failed to trigger history collection')
      })
    })

    // Set up refresh button
    $('#history-refresh-status').off('click')
    $('#history-refresh-status').on('click', () => {
      this.refreshStatus()
    })

    // Load configuration
    const waitMessage: REXWaitForConfigurationMessage = {
      messageType: 'waitForConfiguration',
      timeoutMs: 10000
    }

    chrome.runtime.sendMessage(waitMessage).then((responses: REXMessageResponse[]) => {
      const reply = successfulReply<REXWaitForConfigurationMessageResponse>(responses, 'waitForConfiguration')

      if (reply === undefined) {
        return
      }

      const config = reply.configuration['history'] as {
        collection_interval_minutes?: number;
        lookback_days?: number;
        category_lists?: string[];
        generate_top_domains?: boolean;
        top_domains_count?: number;
        top_domains_list_name?: string;
      }

      if (config) {
        $('#history-config-interval').text(config.collection_interval_minutes?.toString() ?? 'N/A')
        $('#history-config-lookback').text(config.lookback_days?.toString() ?? 'N/A')
        $('#history-config-category-lists').text(config.category_lists?.join(', ') ?? 'None')
        $('#history-config-top-domains').text(config.generate_top_domains ? 'Yes' : 'No')
        $('#history-config-top-domains-count').text(config.top_domains_count?.toString() ?? 'N/A')
      }
    })
  }

  refreshStatus() {
    // Fetch collection status from service worker
    chrome.runtime.sendMessage({
      messageType: 'getHistoryStatus'
    }).then((responses: REXMessageResponse[]) => {
      const reply = successfulReply<REXHistoryStatusMessageResponse>(responses, 'getHistoryStatus')

      if (reply === undefined) {
        throw new Error('No status in the reply to getHistoryStatus')
      }

      const status = reply.status

      if (status.lastCollectionTime) {
        const lastCollectionDate = new Date(status.lastCollectionTime)
        $('#history-last-collection').text(lastCollectionDate.toLocaleString())
      } else {
        $('#history-last-collection').text('Never')
      }

      $('#history-items-collected').text(status.itemsCollected?.toString() ?? '0')

      if (status.isCollecting) {
        $('#history-trigger-collection').prop('disabled', true)
        $('#history-trigger-collection').text('Collecting...')
      } else {
        $('#history-trigger-collection').prop('disabled', false)
        $('#history-trigger-collection').text('Collect Now')
      }
    }).catch((error) => {
      console.error('Failed to fetch history status:', error)
      $('#history-last-collection').text('Error')
      $('#history-items-collected').text('Error')
    })
  }
}

const plugin = new HistoryExtensionModule()

registerREXModule(plugin)

export default plugin
