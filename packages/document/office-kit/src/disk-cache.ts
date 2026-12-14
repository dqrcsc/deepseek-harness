/** Bounded SHA-256 disk LRU cache for converted Office preview PDFs. */
import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readPdf } from './output.ts'

/** Configuration bounds for {@link PreviewDiskCache}. */
export interface PreviewDiskCacheOptions {
  /** Absolute directory owning `<sha256>.pdf` and `<sha256>.meta.json` pairs. */
  readonly root: string
  /** Inclusive byte budget across retained PDF files; `0` disables disk caching. */
  readonly maxBytes: number
  /** Maximum valid PDF size accepted when reading cached entries. */
  readonly maxOutputBytes: number
}

/** Validated cached PDF preview returned by {@link PreviewDiskCache.get}. */
export interface PreviewDiskCacheEntry {
  readonly kind: 'pdf'
  readonly pdf: Uint8Array
  readonly missingFonts: string[]
}

/** Inputs that determine whether a cached PDF preview remains valid for a source file. */
export interface PreviewCacheKeyInput {
  /** Engine installation identity (platform, arch, and resolved Kit entry). */
  readonly engineRuntimeKey: string
  /** Lowercase Office source extension (for example `pptx` or `docx`). */
  readonly extension: string
  /** Configured PDF export DPI (`maxImageResolution`). */
  readonly maxImageResolution: number
  /** Canonical digest of font lookup and fallback settings. */
  readonly fontConfigHash: string
  /** Complete source document bytes. */
  readonly sourceBytes: Uint8Array
}

/** Font configuration fields that influence LibreOffice PDF rendering output. */
export interface PreviewFontConfigInput {
  readonly fontDirectories?: readonly string[]
  readonly fontFallbacks?: readonly (readonly string[])[]
  readonly maxFontFiles: number
  readonly maxFontFileBytes: number
  readonly maxLoadedFontBytes: number
}

interface DiskMeta {
  readonly schemaVersion: 1
  readonly missingFonts: readonly string[]
  readonly bytes: number
  readonly lastAccessedAt: number
}

const CACHE_KEY_PATTERN = /^[0-9a-f]{64}$/u
const PDF_ENTRY_PATTERN = /^([0-9a-f]{64})\.pdf$/u

/**
 * Compute a deterministic digest for font configuration fields that affect rendered PDF output.
 * @param config - Font directories, fallback lists, and font loading limits.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
export function computeFontConfigHash(config: PreviewFontConfigInput): string {
  return createHash('sha256')
    .update(JSON.stringify({
      fontDirectories: config.fontDirectories ?? null,
      fontFallbacks: config.fontFallbacks ?? null,
      maxFontFiles: config.maxFontFiles,
      maxFontFileBytes: config.maxFontFileBytes,
      maxLoadedFontBytes: config.maxLoadedFontBytes,
    }))
    .digest('hex')
}

/**
 * Compute the content-addressed disk cache key for one Office PDF preview.
 * @param input - Engine identity, extension, DPI, font digest, and source bytes.
 * @returns Lowercase 64-character SHA-256 hex key.
 */
export function computePreviewCacheKey(input: PreviewCacheKeyInput): string {
  const sourceDigest = createHash('sha256').update(input.sourceBytes).digest('hex')
  return createHash('sha256')
    .update(input.engineRuntimeKey)
    .update('\0')
    .update(input.extension)
    .update('\0')
    .update(String(input.maxImageResolution))
    .update('\0')
    .update(input.fontConfigHash)
    .update('\0')
    .update(sourceDigest)
    .digest('hex')
}

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function parseMeta(raw: string): DiskMeta | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    // Malformed metadata triggers entry invalidation and safe live fallback.
    void error
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const candidate = parsed as Partial<DiskMeta>
  if (candidate.schemaVersion !== 1) return undefined
  if (!Array.isArray(candidate.missingFonts) || !candidate.missingFonts.every(item => typeof item === 'string')) {
    return undefined
  }
  if (typeof candidate.bytes !== 'number' || !Number.isSafeInteger(candidate.bytes) || candidate.bytes <= 0) {
    return undefined
  }
  if (typeof candidate.lastAccessedAt !== 'number' || !Number.isFinite(candidate.lastAccessedAt)) {
    return undefined
  }
  return {
    schemaVersion: 1,
    missingFonts: [...candidate.missingFonts],
    bytes: candidate.bytes,
    lastAccessedAt: candidate.lastAccessedAt,
  }
}

async function atomicWrite(targetPath: string, data: Uint8Array | string): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, data, { flag: 'wx', mode: 0o600 })
    await rename(tempPath, targetPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch((_cleanupError: unknown) => undefined)
    throw error
  }
}

/**
 * Persistent content-addressed PDF preview cache with atomic writes, corruption recovery, and LRU eviction.
 * Disk failures are logged and contained so callers always fall back safely to live conversion.
 */
export class PreviewDiskCache {
  private disposed = false
  private writing: Promise<void> = Promise.resolve()
  private readonly pending = new Set<Promise<unknown>>()

  /**
   * @param options - Cache directory, total byte budget, and maximum readable PDF size.
   * @param warn - Receives non-fatal disk read, write, corruption, or eviction warnings.
   */
  constructor(
    private readonly options: PreviewDiskCacheOptions,
    private readonly warn: (message: string) => void,
  ) {}

  private isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Look up a cached PDF preview by its SHA-256 cache key.
   * @param cacheKey - Lowercase 64-character hex digest from {@link computePreviewCacheKey}.
   * @param signal - Optional caller cancellation signal.
   * @returns Validated PDF bytes and missing font list on hit, or `undefined` on miss or corruption.
   */
  async get(cacheKey: string, signal?: AbortSignal): Promise<PreviewDiskCacheEntry | undefined> {
    signal?.throwIfAborted()
    if (this.disposed || this.options.maxBytes <= 0 || !CACHE_KEY_PATTERN.test(cacheKey)) return undefined
    const pdfPath = join(this.options.root, `${cacheKey}.pdf`)
    const metaPath = join(this.options.root, `${cacheKey}.meta.json`)

    let metaRaw: string
    try {
      metaRaw = await readFile(metaPath, 'utf8')
    } catch (error: unknown) {
      if (isMissingPath(error)) return undefined
      this.warn(`office-kit: preview disk cache could not read metadata for ${cacheKey}: ${String(error)}`)
      return undefined
    }
    signal?.throwIfAborted()

    const meta = parseMeta(metaRaw)
    if (meta === undefined) {
      this.warn(`office-kit: removing corrupted preview cache metadata for ${cacheKey}`)
      await this.removePair(cacheKey)
      return undefined
    }

    const effectiveSignal = signal ?? new AbortController().signal
    let pdf: Uint8Array
    try {
      pdf = await readPdf(pdfPath, this.options.maxOutputBytes, effectiveSignal)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (isMissingPath(error)) {
        await this.removePair(cacheKey)
        return undefined
      }
      this.warn(`office-kit: removing unreadable cached preview PDF for ${cacheKey}: ${String(error)}`)
      await this.removePair(cacheKey)
      return undefined
    }

    if (pdf.byteLength !== meta.bytes) {
      this.warn(`office-kit: removing size-mismatched cached preview PDF for ${cacheKey}`)
      await this.removePair(cacheKey)
      return undefined
    }

    if (!this.isDisposed()) {
      void this.track(this.touch(cacheKey, meta))
    }
    return { kind: 'pdf', pdf: Uint8Array.from(pdf), missingFonts: [...meta.missingFonts] }
  }

  /**
   * Persist one converted PDF preview atomically and evict least-recently-used entries above `maxBytes`.
   * @param cacheKey - Lowercase 64-character hex digest from {@link computePreviewCacheKey}.
   * @param pdf - Complete validated PDF bytes.
   * @param missingFonts - Missing font families reported by the converter.
   * @returns Completion once the serialized write and eviction settle.
   */
  put(cacheKey: string, pdf: Uint8Array, missingFonts: readonly string[]): Promise<void> {
    if (this.disposed || this.options.maxBytes <= 0 || !CACHE_KEY_PATTERN.test(cacheKey)) {
      return Promise.resolve()
    }
    if (pdf.byteLength === 0 || pdf.byteLength > this.options.maxBytes) {
      return Promise.resolve()
    }
    const copy = Uint8Array.from(pdf)
    const fonts = [...missingFonts]
    const next = this.writing.then(() => this.putNow(cacheKey, copy, fonts))
    this.writing = next.catch((_containedError: unknown) => undefined)
    return this.track(next)
  }

  /**
   * Stop accepting new reads or writes and wait for all in-flight cache I/O to settle.
   * @returns Completion after queued writes and access-time updates finish.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.writing
    while (this.pending.size > 0) {
      await Promise.allSettled(this.pending)
    }
  }

  private async putNow(cacheKey: string, pdf: Uint8Array, missingFonts: readonly string[]): Promise<void> {
    if (this.disposed) return
    try {
      await mkdir(this.options.root, { recursive: true, mode: 0o700 })
      const pdfPath = join(this.options.root, `${cacheKey}.pdf`)
      const metaPath = join(this.options.root, `${cacheKey}.meta.json`)
      const meta: DiskMeta = {
        schemaVersion: 1,
        missingFonts,
        bytes: pdf.byteLength,
        lastAccessedAt: Date.now(),
      }
      await atomicWrite(pdfPath, pdf)
      await atomicWrite(metaPath, `${JSON.stringify(meta)}\n`)
      await this.evictIfNeeded(cacheKey)
    } catch (error: unknown) {
      this.warn(`office-kit: failed to persist preview cache entry ${cacheKey}: ${String(error)}`)
    }
  }

  private async touch(cacheKey: string, meta: DiskMeta): Promise<void> {
    if (this.disposed) return
    const now = Date.now()
    const pdfPath = join(this.options.root, `${cacheKey}.pdf`)
    const metaPath = join(this.options.root, `${cacheKey}.meta.json`)
    try {
      const updated: DiskMeta = { ...meta, lastAccessedAt: now }
      await atomicWrite(metaPath, `${JSON.stringify(updated)}\n`)
      const date = new Date(now)
      await utimes(pdfPath, date, date).catch((_utimesError: unknown) => undefined)
    } catch (error: unknown) {
      // Updating LRU timestamps is best-effort and never invalidates a cache hit.
      void error
    }
  }

  private async evictIfNeeded(protectedKey: string): Promise<void> {
    const dirents = await readdir(this.options.root, { withFileTypes: true }).catch((_missing: unknown) => [] as Dirent[])
    const items: Array<{ readonly key: string; readonly bytes: number; readonly lastAccessedAt: number }> = []
    let totalBytes = 0
    for (const dirent of dirents) {
      if (!dirent.isFile()) continue
      const match = PDF_ENTRY_PATTERN.exec(dirent.name)
      if (match === null) continue
      const key = match[1] as string
      const pdfPath = join(this.options.root, dirent.name)
      try {
        const info = await lstat(pdfPath)
        if (!info.isFile()) continue
        const metaRaw = await readFile(join(this.options.root, `${key}.meta.json`), 'utf8').catch(() => undefined)
        const meta = metaRaw === undefined ? undefined : parseMeta(metaRaw)
        const lastAccessedAt = meta?.lastAccessedAt ?? info.mtimeMs
        totalBytes += info.size
        items.push({ key, bytes: info.size, lastAccessedAt })
      } catch (error: unknown) {
        // Concurrent removal is ignored during eviction scans.
        void error
      }
    }
    if (totalBytes <= this.options.maxBytes) return
    items.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.key.localeCompare(b.key))
    for (const item of items) {
      if (totalBytes <= this.options.maxBytes) break
      if (item.key === protectedKey) continue
      await this.removePair(item.key)
      totalBytes -= item.bytes
    }
  }

  private async removePair(cacheKey: string): Promise<void> {
    await Promise.allSettled([
      rm(join(this.options.root, `${cacheKey}.pdf`), { force: true }),
      rm(join(this.options.root, `${cacheKey}.meta.json`), { force: true }),
    ])
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation)
    const cleanup = (): void => { this.pending.delete(operation) }
    operation.then(cleanup, cleanup)
    return operation
  }
}
