/** Debounced background Office prewarming: coalescing, cancellation, session isolation, and failure containment. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as OfficePrewarm from '../src/office-prewarm.ts'
import type { ArtifactRevision } from '../src/artifact-snapshots.ts'

function sid(value: string): SessionId {
  return brandString<SessionId>(value)
}

function makeRevision(overrides: Partial<ArtifactRevision> = {}): ArtifactRevision {
  return {
    id: 'rev-1',
    sessionId: sid('sess-1'),
    turn: 1,
    timestamp: Date.now(),
    path: 'deck.pptx',
    absolutePath: '/workspace/deck.pptx',
    sha256: 'a'.repeat(64),
    size: 1024,
    binary: true,
    source: 'workspace-scan',
    ...overrides,
  }
}

describe('OfficePrewarmCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces rapid rewrites and aborts superseded in-flight renders for the same file', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    let releaseFirst!: () => void
    const run = vi.fn<OfficePrewarm.OfficePrewarmRunner>((_scope, _path, signal) => {
      signals.push(signal)
      if (signals.length === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
      return Promise.resolve()
    })

    const coordinator = new OfficePrewarm.OfficePrewarmCoordinator(
      300,
      OfficePrewarm.DEFAULT_PREWARM_EXTENSIONS,
      run,
    )

    const target: OfficePrewarm.OfficePrewarmTarget = {
      sessionId: sid('s1'),
      workspaceRoot: '/workspace',
      absolutePath: '/workspace/report.pptx',
    }

    // Two writes within the debounce window coalesce into a single render.
    coordinator.schedule(target)
    vi.advanceTimersByTime(150)
    coordinator.schedule(target)
    vi.advanceTimersByTime(299)
    expect(run).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(signals[0]?.aborted).toBe(false)

    // Another write while the first render is in flight aborts the stale render and starts a fresh one after debounce.
    coordinator.schedule(target)
    expect(signals[0]?.aborted).toBe(true)
    releaseFirst()

    vi.advanceTimersByTime(300)
    expect(run).toHaveBeenCalledTimes(2)
    expect(signals[1]?.aborted).toBe(false)

    coordinator.dispose()
  })

  it('cancels pending timers and active renders on session disposal and contains errors silently', async () => {
    vi.useFakeTimers()
    const debugMessages: string[] = []
    const abortedByPath = new Map<string, boolean>()

    const run = vi.fn<OfficePrewarm.OfficePrewarmRunner>((_scope, path, signal) => {
      abortedByPath.set(path, false)
      signal.addEventListener('abort', () => { abortedByPath.set(path, true) }, { once: true })
      if (path.endsWith('fail.docx')) {
        return Promise.reject(new Error('converter busy'))
      }
      return new Promise<void>(() => {})
    })

    const coordinator = new OfficePrewarm.OfficePrewarmCoordinator(
      100,
      OfficePrewarm.DEFAULT_PREWARM_EXTENSIONS,
      run,
      (msg) => { debugMessages.push(msg) },
    )

    coordinator.schedule({ sessionId: sid('s1'), workspaceRoot: '/ws', absolutePath: '/ws/live.pptx' })
    coordinator.schedule({ sessionId: sid('s1'), workspaceRoot: '/ws', absolutePath: '/ws/fail.docx' })
    coordinator.schedule({ sessionId: sid('s2'), workspaceRoot: '/ws2', absolutePath: '/ws2/other.pptx' })
    vi.advanceTimersByTime(100)
    await Promise.resolve()
    await Promise.resolve()

    expect(debugMessages).toHaveLength(1)
    expect(debugMessages[0]).toContain('converter busy')

    // Pending timer for s1 plus active render for s1 are both cancelled without affecting s2.
    coordinator.schedule({ sessionId: sid('s1'), workspaceRoot: '/ws', absolutePath: '/ws/queued.ppt' })
    coordinator.cancelSession(sid('s1'))
    expect(abortedByPath.get('/ws/live.pptx')).toBe(true)
    expect(abortedByPath.get('/ws2/other.pptx')).toBe(false)

    vi.advanceTimersByTime(200)
    expect(run.mock.calls.some(call => call[1] === '/ws/queued.ppt')).toBe(false)

    coordinator.dispose()
    expect(abortedByPath.get('/ws2/other.pptx')).toBe(true)
  })

  it('extracts candidate Office paths from tool inputs', () => {
    const extSet = new Set(OfficePrewarm.DEFAULT_PREWARM_EXTENSIONS)
    expect(OfficePrewarm.extractOfficePathsFromToolInput({
      outputPath: 'slides/q4.pptx',
      files: [{ path: 'brief.DOCX' }, 'notes.md'],
    }, extSet)).toEqual(['slides/q4.pptx', 'brief.DOCX'])
    expect(OfficePrewarm.extractOfficePathsFromToolInput(null, extSet)).toEqual([])
  })
})

describe('office-prewarm Cordis plugin', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('prewarms Office files from artifact-snapshots/recorded and ignores pre-edit or non-Office revisions', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    const render = vi.fn().mockResolvedValue({ absolutePath: '/workspace/deck.pptx', version: 'v1' })
    ctx.provide('officeKit', { render } as never)
    await ctx.plugin(OfficePrewarm, { debounceMs: 50 })

    // Ignored: pre-edit snapshot & non-Office markdown file.
    ctx.emit('artifact-snapshots/recorded', makeRevision({ source: 'pre-edit' }), '/workspace')
    ctx.emit('artifact-snapshots/recorded', makeRevision({
      path: 'README.md',
      absolutePath: '/workspace/README.md',
      source: 'file-tool',
    }), '/workspace')

    // Accepted: newly produced pptx.
    ctx.emit('artifact-snapshots/recorded', makeRevision({ source: 'workspace-scan' }), '/workspace')
    vi.advanceTimersByTime(50)
    await Promise.resolve()

    expect(render).toHaveBeenCalledTimes(1)
    expect(render).toHaveBeenCalledWith(
      { sessionId: sid('sess-1'), workspaceRoot: '/workspace' },
      '/workspace/deck.pptx',
      'background',
      expect.any(AbortSignal),
    )

    // Session disposal cancels any newly scheduled render cleanly.
    ctx.emit('artifact-snapshots/recorded', makeRevision({
      path: 'memo.docx',
      absolutePath: '/workspace/memo.docx',
      source: 'file-tool',
    }), '/workspace')
    ctx.emit('session/disposed', { id: sid('sess-1') } as Session)
    vi.advanceTimersByTime(100)
    expect(render).toHaveBeenCalledTimes(1)

    await ctx.fiber.dispose()
  })
})
