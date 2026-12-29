# rex-history

Current release: `v0.1.0`. Versions follow rex-core's rule: [RELEASING.md](https://github.com/bric-digital/rex-core/blob/main/RELEASING.md).

Older tags: `v1.0.0` predates rex-core's versioning rule and is older than `v0.1.0`, so the highest tag number is not the latest release. Compare tags by date, not by number. When this module moves to rex-core 1.x, its first release skips `v1.0.0`, because that tag already exists and tags are never moved.

REX module for collecting web browsing history via the `chrome.history` API.

## Overview

**rex-history** collects browsing history data for research purposes. It:

- Queries browser history at configurable intervals
- Records every visit with the address and title as Chrome reports them, and the registered domain
- Tags each visit with categories from category lists, when the extension supplies a category lookup
- Transmits data via webmunk-passive-data-kit

## Configuration

This module reads from the `history` section of the backend config.

### Configuration Source of Truth

- `rex-history` reads its module configuration from rex-core (`REXConfiguration.history`).
- It does **not** support a module-local configuration override key in storage.
- Category matching (`category_lists`) uses list names from `history` config and asks the extension's category lookup for each one. See [Category tagging](#category-tagging). Collection does not wait for the lists.

### Schema

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `enabled` | boolean | Yes | - | Enable/disable history collection |
| `collection_interval_minutes` | number | No | 5 | How often to collect history (in minutes) |
| `lookback_days` | number | No | 1 | How far back to query history |
| `collect_after_install` | boolean | No | true | When false, collection stops at the install time reported by rex-core, so only history from before install (back to `lookback_days`) is collected. Without an install time, the time of the first collection is used and stored. |
| `collection_page_size` | number | No | 1000 | Per-request page size for the collection loop's `chrome.history.search` calls. Not a collection cap: the loop paginates by visit-time cursor until a page is empty, so every record is still collected. Smaller pages reduce per-request memory/latency in the service worker at the cost of more iterations. |
| `category_lists` | string[] | No | [] | List names - used to attach category metadata to URLs |

### Example

```json
{
  "history": {
    "enabled": true,
    "collection_interval_minutes": 5,
    "lookback_days": 1,
    "category_lists": ["ai-chatbots", "serp", "news-sites", "banking-sites"]
  }
}
```

### Recorded fields

Every visit produces a `rex-history-visit` record. Its `url`, `recorded_url` and `title` are what Chrome reports, and `domain` is the registered domain, or the host itself when the host has no registered domain (an IP address, `localhost`), or `not available` when the address has no host. A visit above `max_visits_per_url` is recorded as a `rex-history-visit-aggregate` record with the same fields. rex-history does not hide, shorten or replace any part of an address, and no list changes a record's address, title or domain. A record has an empty `categories` list when it was collected before its category lists loaded, or when the extension sets no category lookup.

### Category Lists (`category_lists`)

**Purpose**: Tag URLs with category metadata without modifying them.

**Behavior**:
- URLs matching a category list get tagged with category metadata from the list entry
- URL, title, and domain are NOT modified
- Multiple categories can be attached if URL matches multiple lists

**Use case**: Classify URLs for analysis (e.g., tag all AI chatbots, all news sites, all search engines)

### Reducing what is recorded

To keep less of an address, add a content processor that runs after collection. The settings `allow_lists`, `filter_lists` and `domain_only_lists` are no longer part of the `history` configuration; they moved to the `content_processing_redaction_url` configuration of [rex-content-processing-redaction-url](https://github.com/bric-digital/rex-content-processing-redaction-url).

### List References

The `category_lists` field holds list names. With rex-lists, they name lists in the `lists` configuration section. See [rex-lists](https://github.com/bric-digital/rex-lists) for list format documentation.

## Category tagging

rex-history does not read lists itself. Category tagging is off until the extension's service worker calls `setCategoryLookup(lookup, listsLoaded?)`:

- `lookup(url, listName)` returns the entry of the list `listName` that `url` matches, or `null`. The entry needs `pattern_type` and `metadata.category`. When a URL matches more than one configured list, the visit keeps the categories of the most specific matches.
- The optional `listsLoaded()` reports whether the lists have loaded, shown as `listsReady` in the module status.

Without a lookup, every visit has an empty `categories` list, and if `category_lists` is set, rex-history logs one warning.

With rex-lists:

```typescript
import { setCategoryLookup } from '@bric/rex-history/service-worker'
import { listsLoaded } from '@bric/rex-lists/service-worker'
import { matchDomainAgainstList } from '@bric/rex-lists'

setCategoryLookup(matchDomainAgainstList, listsLoaded)
```

Importing `@bric/rex-lists/service-worker` also loads the `lists` section of the configuration into the lists database, and edits made through `rex-lists-front-end` are visible to the lookup right away.

## Messages

### `resetHistoryCollection`

Restarts collection from the first-run starting point (`lookback_days` before the install time). It waits for a collection in progress to finish, then collects again, so every visit from that point is emitted again. Records already collected are not touched: the caller decides whether to clear or keep them. Once the first collection pass after the reset ends, the reply holds an entry from rex-history with `outcome: 'success'`, or `outcome: 'error'` and an `error` message.

### `getOldestHistoryAge`

Answers `{ ageSeconds }`: how long ago the oldest visit in the browser's history was, or `null` when the history is empty or cannot be read. Chrome's history search reports only each address's most recent visit, so an address first visited long ago and again today looks recent. The module therefore keeps asking for any address with a visit older than the oldest found so far, and reads that address's visits for the real time. It stops when nothing older exists, when the age reaches `lookback_days`, or after 50 steps. The age is always that of a visit in the history, so it is never older than the real oldest visit; when the search stops early it can be younger.

### `getOldestHistoryAge`

Answers `{ ageSeconds }`: how long ago the oldest visit in the browser's history was, or `null` when the history is empty or cannot be read. Chrome's history search reports only each address's most recent visit, so an address first visited long ago and again today looks recent. The module therefore keeps asking for any address with a visit older than the oldest found so far, and reads that address's visits for the real time. It stops when nothing older exists, when the age reaches `lookback_days`, or after 50 steps. The age is always that of a visit in the history, so it is never older than the real oldest visit; when the search stops early it can be younger.

## Dependencies

This module requires:

- **[@bric/rex-core](https://github.com/bric-digital/rex-core)** - Core REX framework (required)
- **[@bric/rex-lists](https://github.com/bric-digital/rex-lists)** - Not required. An extension that wants category tagging can build the lookup from it; see [Category tagging](#category-tagging).
- **[@bric/webmunk-passive-data-kit](https://github.com/bric-digital/webmunk-passive-data-kit)** - Data transmission (required for data upload)

## Installation

Add to your extension's `package.json` dependencies:

```json
{
  "dependencies": {
    "@bric/rex-core": "github:bric-digital/rex-core#main",
    "@bric/webmunk-passive-data-kit": "github:bric-digital/webmunk-passive-data-kit#main",
    "@bric/rex-history": "github:bric-digital/rex-history#main"
  }
}
```

Then run `npm install`.

## Module Context Exports

- `./extension` - Extension UI context
- `./browser` - Browser/content script context
- `./service-worker` - Service worker context (main collection logic)

## License

Apache 2.0
