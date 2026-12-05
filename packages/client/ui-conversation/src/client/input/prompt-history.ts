/**
 * Cross-session persistent composer prompt history backed by browser `localStorage`,
 * with consecutive-repeat folding, bounded retention, and graceful fallback when
 * storage is unavailable or full.
 */

/** Browser `localStorage` key storing the newest-first prompt history array. */
export const PROMPT_HISTORY_STORAGE_KEY = 'dsh.composer.promptHistory.v1'

/** Default maximum number of distinct consecutive prompts retained locally. */
export const DEFAULT_MAX_PROMPT_HISTORY = 100

/** Read/write prompt history contract injected into `SessionInputShell`. */
export interface PromptHistoryStore {
  /** Return persisted prompts ordered newest first. */
  entries(): readonly string[]
  /** Record one submitted prompt (blank text ignored; consecutive duplicates folded). */
  record(text: string): void
}

/** Configuration options for `BrowserPromptHistoryStore`. */
export interface BrowserPromptHistoryOptions {
  /** Storage backend (defaults to `globalThis.localStorage` when available). */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null | undefined
  /** Storage key override (defaults to `PROMPT_HISTORY_STORAGE_KEY`). */
  readonly key?: string | undefined
  /** Maximum number of retained entries (defaults to `100`). */
  readonly maxEntries?: number | undefined
}

function parseStoredPrompts(raw: string | null, maxEntries: number): string[] {
  if (raw === null || raw === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // Corrupted localStorage JSON resets cleanly rather than blocking prompt recall.
    void error
    return []
  }
  if (!Array.isArray(parsed)) return []
  const result: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string' || item.trim() === '') continue
    if (result.at(-1) === item) continue
    result.push(item)
    if (result.length >= maxEntries) break
  }
  return result
}

/**
 * Browser-backed prompt history shared across all sessions and tabs on the same origin.
 * Reads fresh from storage so submissions in other tabs or sessions appear immediately.
 */
export class BrowserPromptHistoryStore implements PromptHistoryStore {
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  private readonly key: string
  private readonly maxEntries: number
  private memoryEntries: string[] = []

  constructor(options: BrowserPromptHistoryOptions = {}) {
    if (options.storage !== undefined) {
      this.storage = options.storage
    } else if (typeof localStorage !== 'undefined') {
      this.storage = localStorage
    } else {
      this.storage = null
    }
    this.key = options.key ?? PROMPT_HISTORY_STORAGE_KEY
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_PROMPT_HISTORY)
    this.memoryEntries = this.readFromStorage() ?? []
  }

  entries(): readonly string[] {
    const stored = this.readFromStorage()
    if (stored !== undefined) {
      this.memoryEntries = stored
    }
    return this.memoryEntries
  }

  record(text: string): void {
    if (text.trim() === '') return
    const current = [...this.entries()]
    if (current[0] === text) return
    const next = [text, ...current].slice(0, this.maxEntries)
    this.memoryEntries = next
    if (this.storage === null) return
    try {
      this.storage.setItem(this.key, JSON.stringify(next))
    } catch (error) {
      // Storage quota exhaustion or private-mode restrictions keep the in-memory copy alive.
      void error
    }
  }

  private readFromStorage(): string[] | undefined {
    if (this.storage === null) return undefined
    try {
      return parseStoredPrompts(this.storage.getItem(this.key), this.maxEntries)
    } catch (error) {
      // SecurityError on restricted storage falls back to in-memory entries.
      void error
      return undefined
    }
  }
}
