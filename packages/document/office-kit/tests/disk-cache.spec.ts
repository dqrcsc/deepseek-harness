/** Persistent SHA-256 preview disk cache: key isolation, LRU eviction, corruption recovery, and provider reuse. */
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Converter, ConverterOptions } from '@deepseek-ai/libreoffice-kit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import OfficeKit, { Config, type OfficeKitRequest, type OfficeSourceKey } from '../src/index.ts'
import {
  computeFontConfigHash,
  computePreviewCacheKey,
  PreviewDiskCache,
} from '../src/disk-cache.ts'

const kit = vi.hoisted(() => ({ create: vi.fn<(options?: ConverterOptions) => Promise<Converter>>() }))
vi.mock('@deepseek-ai/libreoffice-kit', () => ({ createConverter: kit.create }))

function makePdf(tag: string, minBytes = 0): Uint8Array {
  const header = `%PDF-1.7\n% ${tag}\n`
  const footer = '\n%%EOF\n'
  const padLen = Math.max(0, minBytes - header.length - footer.length)
  return Buffer.from(`${header}${'x'.repeat(padLen)}${footer}`)
}

describe('PreviewDiskCache', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-office-disk-cache-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('isolates cache keys across runtime, extension, DPI, font config, and source bytes', () => {
    const baseFontHash = computeFontConfigHash({
      fontDirectories: ['/fonts/a'],
      fontFallbacks: [['PingFang SC', 'Noto Sans CJK']],
      maxFontFiles: 100,
      maxFontFileBytes: 1024,
      maxLoadedFontBytes: 4096,
    })
    const altFontHash = computeFontConfigHash({
      fontDirectories: ['/fonts/b'],
      fontFallbacks: [['PingFang SC', 'Noto Sans CJK']],
      maxFontFiles: 100,
      maxFontFileBytes: 1024,
      maxLoadedFontBytes: 4096,
    })
    expect(altFontHash).not.toBe(baseFontHash)

    const base = {
      engineRuntimeKey: 'darwin:arm64:file:///kit/v1',
      extension: 'pptx',
      maxImageResolution: 144,
      fontConfigHash: baseFontHash,
      sourceBytes: new Uint8Array([1, 2, 3]),
    }
    const keys = [
      computePreviewCacheKey(base),
      computePreviewCacheKey({ ...base, engineRuntimeKey: 'darwin:arm64:file:///kit/v2' }),
      computePreviewCacheKey({ ...base, extension: 'docx' }),
      computePreviewCacheKey({ ...base, maxImageResolution: 192 }),
      computePreviewCacheKey({ ...base, fontConfigHash: altFontHash }),
      computePreviewCacheKey({ ...base, sourceBytes: new Uint8Array([1, 2, 4]) }),
    ]
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('persists PDFs and missingFonts atomically and evicts least-recently-used entries above maxBytes', async () => {
    const warn = vi.fn<(message: string) => void>()
    const pdfA = makePdf('A', 64)
    const pdfB = makePdf('B', 64)
    const pdfC = makePdf('C', 64)
    const cache = new PreviewDiskCache({ root, maxBytes: 140, maxOutputBytes: 1024 }, warn)
    onTestFinished(() => cache.dispose())

    const keyA = 'a'.repeat(64)
    const keyB = 'b'.repeat(64)
    const keyC = 'c'.repeat(64)

    await cache.put(keyA, pdfA, ['Songti SC'])
    await new Promise(resolve => setTimeout(resolve, 10))
    await cache.put(keyB, pdfB, ['Heiti SC'])
    await new Promise(resolve => setTimeout(resolve, 10))

    // Access A so B becomes the least-recently-used entry.
    const hitA = await cache.get(keyA)
    expect(hitA).toEqual({ kind: 'pdf', pdf: Uint8Array.from(pdfA), missingFonts: ['Songti SC'] })
    await cache.dispose()

    const cache2 = new PreviewDiskCache({ root, maxBytes: 140, maxOutputBytes: 1024 }, warn)
    onTestFinished(() => cache2.dispose())
    await new Promise(resolve => setTimeout(resolve, 10))
    await cache2.put(keyC, pdfC, [])

    expect(await cache2.get(keyB)).toBeUndefined()
    expect(await cache2.get(keyA)).toEqual({ kind: 'pdf', pdf: Uint8Array.from(pdfA), missingFonts: ['Songti SC'] })
    expect(await cache2.get(keyC)).toEqual({ kind: 'pdf', pdf: Uint8Array.from(pdfC), missingFonts: [] })
    expect(warn).not.toHaveBeenCalled()
  })

  it('recovers cleanly from corrupted metadata, truncated PDFs, and size mismatches', async () => {
    const warn = vi.fn<(message: string) => void>()
    const cache = new PreviewDiskCache({ root, maxBytes: 4096, maxOutputBytes: 1024 }, warn)
    onTestFinished(() => cache.dispose())

    const keyBadMeta = '1'.repeat(64)
    await writeFile(join(root, `${keyBadMeta}.meta.json`), '{broken-json')
    await writeFile(join(root, `${keyBadMeta}.pdf`), makePdf('bad-meta'))
    expect(await cache.get(keyBadMeta)).toBeUndefined()

    const keyTruncated = '2'.repeat(64)
    const truncated = Buffer.from('%PDF-1.7\ntruncated')
    await writeFile(join(root, `${keyTruncated}.pdf`), truncated)
    await writeFile(join(root, `${keyTruncated}.meta.json`), JSON.stringify({
      schemaVersion: 1,
      missingFonts: [],
      bytes: truncated.byteLength,
      lastAccessedAt: Date.now(),
    }))
    expect(await cache.get(keyTruncated)).toBeUndefined()

    const keyMismatch = '3'.repeat(64)
    const valid = makePdf('mismatch')
    await writeFile(join(root, `${keyMismatch}.pdf`), valid)
    await writeFile(join(root, `${keyMismatch}.meta.json`), JSON.stringify({
      schemaVersion: 1,
      missingFonts: [],
      bytes: valid.byteLength + 10,
      lastAccessedAt: Date.now(),
    }))
    expect(await cache.get(keyMismatch)).toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(3)
    expect(await readdir(root)).toEqual([])
  })

  it('serves cached PDF previews across OfficeKit restarts without starting LibreOffice', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), 'dsh-office-out-'))
    const cacheDir = join(root, 'preview-cache')
    onTestFinished(() => rm(outputDir, { recursive: true, force: true }))

    const pdf = makePdf('persisted-slide', 128)
    const render = vi.fn<Converter['render']>().mockImplementation(async ({ outputPath }) => {
      await writeFile(outputPath, pdf)
      return { backend: 'native', missingFonts: ['Custom Font'] }
    })
    kit.create.mockReset().mockResolvedValue({
      backend: 'native',
      render,
      dispose: async () => {},
      renderImages: vi.fn<Converter['renderImages']>().mockRejectedValue(new Error('unexpected')),
      convert: vi.fn<Converter['convert']>().mockRejectedValue(new Error('unexpected')),
      recalculate: vi.fn<Converter['recalculate']>().mockRejectedValue(new Error('unexpected')),
    })

    const sourceBytes = new Uint8Array([80, 75, 3, 4, 9, 9])
    const request: OfficeKitRequest = {
      extension: 'pptx',
      priority: 'foreground',
      source: {
        key: brandString<OfficeSourceKey>('deck-1'),
        version: 'v1',
        bytes: sourceBytes.byteLength,
        read: async () => ({ bytes: sourceBytes, version: 'v1' }),
      },
    }

    const ctx1 = new Context()
    await ctx1.plugin(OfficeKit, {
      outputDirectory: outputDir,
      previewCacheDirectory: cacheDir,
      maxDiskCacheBytes: 1024 * 1024,
      maxImageResolution: 144,
    })
    const first = await ctx1.officeKit.convert(request)
    expect(first.pdf).toEqual(Uint8Array.from(pdf))
    expect(first.missingFonts).toEqual(['Custom Font'])
    expect(render).toHaveBeenCalledTimes(1)
    await ctx1.fiber.dispose()

    // Second provider instance simulates a full process restart: memory cache is empty,
    // and LibreOffice Kit must not even be instantiated on disk cache hit.
    kit.create.mockClear()
    render.mockClear()
    const ctx2 = new Context()
    await ctx2.plugin(OfficeKit, {
      outputDirectory: outputDir,
      previewCacheDirectory: cacheDir,
      maxDiskCacheBytes: 1024 * 1024,
      maxImageResolution: 144,
    })
    onTestFinished(() => ctx2.fiber.dispose())
    const second = await ctx2.officeKit.convert(request)
    expect(second.pdf).toEqual(Uint8Array.from(pdf))
    expect(second.missingFonts).toEqual(['Custom Font'])
    expect(kit.create).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()

    // A different DPI misses disk cache and triggers a fresh conversion.
    const ctx3 = new Context()
    await ctx3.plugin(OfficeKit, {
      outputDirectory: outputDir,
      previewCacheDirectory: cacheDir,
      maxDiskCacheBytes: 1024 * 1024,
      maxImageResolution: 192,
    })
    onTestFinished(() => ctx3.fiber.dispose())
    await ctx3.officeKit.convert(request)
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('rejects a relative previewCacheDirectory at construction', () => {
    expect(() => new OfficeKit(new Context(), Config({
      outputDirectory: root,
      previewCacheDirectory: 'relative/cache',
    }))).toThrow('previewCacheDirectory must be an absolute path.')
  })
})
