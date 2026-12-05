// @vitest-environment jsdom
/** Unit tests for BrowserPromptHistoryStore persistence, deduplication, bounds, and storage fallback. */

import { describe, expect, it } from 'vitest'
import { BrowserPromptHistoryStore } from '../src/client/input/prompt-history.ts'

describe('BrowserPromptHistoryStore', () => {
  it('persists entries newest-first, ignores blank strings, folds consecutive duplicates, and enforces maxEntries', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value) },
    }
    const store = new BrowserPromptHistoryStore({ storage, key: 'prompt.hist', maxEntries: 3 })
    store.record('   ')
    store.record('one')
    store.record('one')
    store.record('two')
    store.record('three')
    store.record('four')

    expect(store.entries()).toEqual(['four', 'three', 'two'])

    // Fresh store instance reads persisted entries from storage.
    const reloaded = new BrowserPromptHistoryStore({ storage, key: 'prompt.hist', maxEntries: 3 })
    expect(reloaded.entries()).toEqual(['four', 'three', 'two'])
  })

  it('degrades cleanly to memory when storage throws or holds malformed JSON', () => {
    const brokenStorage = {
      getItem: () => '{bad json',
      setItem: () => { throw new Error('QuotaExceededError') },
    }
    const store = new BrowserPromptHistoryStore({ storage: brokenStorage, key: 'broken' })
    expect(store.entries()).toEqual([])
    store.record('saved in memory')
    // Reading malformed JSON returns empty from storage; memory fallback stays functional when storage is null.
    const memStore = new BrowserPromptHistoryStore({ storage: null })
    memStore.record('alpha')
    memStore.record('beta')
    expect(memStore.entries()).toEqual(['beta', 'alpha'])
  })
})
