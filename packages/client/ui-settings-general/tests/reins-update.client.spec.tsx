// @vitest-environment jsdom
/** Client tests for ReinsUpdateSource, ReinsUpdateRow, and ReinsUpdateModal (including busy-task gating). */

import { useSyncExternalStore } from 'react'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReinsUpdateStatusResponse } from '../src/types.ts'
import { zh } from '../src/client/locales.ts'
import { ReinsUpdateModal } from '../src/client/ReinsUpdateModal.tsx'
import { ReinsUpdateRow } from '../src/client/ReinsUpdateRow.tsx'
import { ReinsUpdateSource, type ReinsUpdateView } from '../src/client/reins-update-source.ts'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const zhDictionary: Readonly<Record<string, string>> = zh

function t(key: string, params?: Readonly<Record<string, unknown>>): string {
  let template = zhDictionary[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    }
  }
  return template
}

const unusedHook = (() => { throw new Error('unused by reins update tests') }) as never
const globalProps: GlobalStandardProps = {
  useSessions: unusedHook,
  useSessionStatus: unusedHook,
  usePanelInfo: selector => selector({ activePanelId: null }),
  useSessionRetainInfo: () => undefined,
  useResource: () => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} }),
  useWorkspaces: unusedHook,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(),
  ...themeHooks(),
}

function makeUseStore(source: ReinsUpdateSource) {
  return <T,>(selector: (value: ReinsUpdateView) => T): T =>
    useSyncExternalStore(listener => source.store.subscribe(listener), () => selector(source.store.getSnapshot()))
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Reins Web auto-update client', () => {
  it('stays inactive when Host does not expose Reins update routes (404)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }))
    const source = new ReinsUpdateSource({ fetchImpl: fetchMock, idlePollMs: 60_000 })
    try {
      await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
      expect(source.store.getSnapshot().available).toBe(false)
      expect(await source.asDesktopBridge().status()).toEqual({ phase: 'idle' })
    } finally {
      source.dispose()
    }
  })

  it('keeps sidebar quiet during silent download and surfaces Install and Restart once ready', async () => {
    let currentStatus: ReinsUpdateStatusResponse = {
      phase: 'downloading',
      currentVersion: 'v1.0.9',
      targetVersion: 'v1.1.0',
      percent: 42,
      updatedAt: '2026-12-05T00:00:00.000Z',
      tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
    }
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(currentStatus))
    const source = new ReinsUpdateSource({ fetchImpl: fetchMock, idlePollMs: 60_000, activePollMs: 60_000 })
    const bridge = source.asDesktopBridge()
    const observed: Array<string> = []
    const off = bridge.subscribe((state) => { observed.push(state.phase) })

    try {
      await waitFor(() => { expect(source.store.getSnapshot().available).toBe(true) })
      expect(await bridge.status()).toEqual({ phase: 'idle' })

      const { rerender } = render(
        <ReinsUpdateRow
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          checkNow={() => source.checkNow()}
          openDialog={() => { source.openDialog() }}
        />,
      )
      expect(screen.getByText('正在后台静默下载新版本 v1.1.0（42%）…')).toBeTruthy()
      expect(document.querySelector('[data-reins-update-ready-dot]')).toBeNull()

      currentStatus = {
        ...currentStatus,
        phase: 'ready',
        percent: 100,
      }
      await source.refresh()
      rerender(
        <ReinsUpdateRow
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          checkNow={() => source.checkNow()}
          openDialog={() => { source.openDialog() }}
        />,
      )
      expect(await bridge.status()).toEqual({ phase: 'ready', version: 'v1.1.0' })
      expect(observed).toContain('ready')
      expect(screen.getByRole('button', { name: '安装并重启' })).toBeTruthy()
      expect(document.querySelector('[data-reins-update-ready-dot]')).not.toBeNull()
    } finally {
      off()
      source.dispose()
    }
  })

  it('blocks installation with busy warning when sessions/jobs run and reloads automatically once idle apply succeeds', async () => {
    let statusPayload: ReinsUpdateStatusResponse = {
      phase: 'ready',
      currentVersion: 'v1.0.9',
      targetVersion: 'v1.1.0',
      percent: 100,
      updatedAt: '2026-12-05T00:00:00.000Z',
      tasks: { busy: true, activeAgentCount: 2, queuedMessageCount: 0, activeJobCount: 1 },
    }
    let applyCalls = 0
    const reloadPage = vi.fn()

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/reins/update/status') {
        return jsonResponse(statusPayload)
      }
      if (url === '/api/reins/update/apply' && init?.method === 'POST') {
        applyCalls += 1
        if (statusPayload.tasks.busy) {
          return jsonResponse({ accepted: false, reason: 'busy', tasks: statusPayload.tasks }, 409)
        }
        statusPayload = { ...statusPayload, phase: 'installing' }
        return jsonResponse({ accepted: true, targetVersion: 'v1.1.0' }, 202)
      }
      return new Response('not found', { status: 404 })
    })

    const source = new ReinsUpdateSource({
      fetchImpl: fetchMock,
      reloadPage,
      idlePollMs: 60_000,
      activePollMs: 60_000,
    })

    try {
      await waitFor(() => { expect(source.store.getSnapshot().available).toBe(true) })
      source.openDialog()

      render(
        <ReinsUpdateModal
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          close={() => { source.closeDialog() }}
          refresh={() => source.refresh()}
          apply={() => source.applyUpdate()}
        />,
      )

      await waitFor(() => {
        expect(screen.getByText('当前有正在运行的会话或任务，请等待完成后再更新')).toBeTruthy()
      })
      expect(screen.getByText('运行中会话：2 个 · 后台任务：1 个')).toBeTruthy()
      expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
      expect(applyCalls).toBe(0)

      // Tasks complete -> recheck unlocks install button.
      statusPayload = {
        ...statusPayload,
        tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
      }
      fireEvent.click(screen.getByRole('button', { name: '重新检测' }))

      await waitFor(() => {
        expect(screen.getByRole('button', { name: '安装并重启' })).toBeTruthy()
      })

      fireEvent.click(screen.getByRole('button', { name: '安装并重启' }))
      await waitFor(() => { expect(applyCalls).toBe(1) })
      expect(source.store.getSnapshot().applying).toBe(true)

      // Host restarts and comes back on v1.1.0 -> automatic reload.
      statusPayload = {
        phase: 'idle',
        currentVersion: 'v1.1.0',
        updatedAt: '2026-12-05T00:05:00.000Z',
        tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
      }
      await source.refresh()
      expect(reloadPage).toHaveBeenCalledTimes(1)
    } finally {
      source.dispose()
    }
  })

  it('retries transient probe failures until the daemon responds and renders error diagnostics in settings', async () => {
    let calls = 0
    const errorStatus: ReinsUpdateStatusResponse = {
      phase: 'error',
      currentVersion: 'v1.0.11',
      updatedAt: '2026-12-15T06:00:00.000Z',
      error: 'Failed to fetch release manifest (CVM timeout; GitHub fetch failed)',
      tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
    }
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1
      if (calls === 1) throw new Error('daemon restarting')
      if (calls === 2) return new Response('service unavailable', { status: 503 })
      if (calls === 3) return jsonResponse({ malformed: true })
      return jsonResponse(errorStatus)
    })

    const source = new ReinsUpdateSource({
      fetchImpl: fetchMock,
      probeRetryMs: 10,
      idlePollMs: 60_000,
      activePollMs: 60_000,
    })

    try {
      await waitFor(() => {
        expect(source.store.getSnapshot().available).toBe(true)
      }, { timeout: 2_000 })
      expect(calls).toBe(4)

      render(
        <ReinsUpdateRow
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          checkNow={() => source.checkNow()}
          openDialog={() => { source.openDialog() }}
        />,
      )
      expect(screen.getByText('检查或下载更新失败，请稍后重试')).toBeTruthy()
      const detail = document.querySelector('[data-reins-update-error-detail]')
      expect(detail?.textContent).toBe(errorStatus.error)
      expect(detail?.getAttribute('title')).toBe(errorStatus.error)
    } finally {
      source.dispose()
    }
  })

  it('re-probes on tab visibility after transient errors but stays silent after 404', async () => {
    let attempt = 0
    const transientFetch = vi.fn<typeof fetch>(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('temporary disconnect')
      return jsonResponse({
        phase: 'idle',
        currentVersion: 'v1.4.0',
        updatedAt: '2026-12-15T06:00:00.000Z',
        tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
      })
    })
    const recoverable = new ReinsUpdateSource({
      fetchImpl: transientFetch,
      probeRetryMs: 60_000,
      idlePollMs: 60_000,
    })
    try {
      await waitFor(() => { expect(transientFetch).toHaveBeenCalledTimes(1) })
      expect(recoverable.store.getSnapshot().available).toBe(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => { expect(recoverable.store.getSnapshot().available).toBe(true) })
      expect(transientFetch).toHaveBeenCalledTimes(2)
    } finally {
      recoverable.dispose()
    }

    const notFoundFetch = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }))
    const unsupported = new ReinsUpdateSource({
      fetchImpl: notFoundFetch,
      probeRetryMs: 10,
      idlePollMs: 60_000,
    })
    try {
      await waitFor(() => { expect(notFoundFetch).toHaveBeenCalledTimes(1) })
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise(resolveSleep => setTimeout(resolveSleep, 40))
      expect(notFoundFetch).toHaveBeenCalledTimes(1)
    } finally {
      unsupported.dispose()
    }
  })

  it('keeps checking active across supervisor signal-file lag and tracks download to ready on first click', async () => {
    vi.useFakeTimers()
    let statusPayload: ReinsUpdateStatusResponse = {
      phase: 'idle',
      currentVersion: 'v1.4.6',
      checkedAt: '2026-12-18T04:00:00.000Z',
      updatedAt: '2026-12-18T04:00:00.000Z',
      tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
    }
    let checkCalls = 0
    let statusCalls = 0
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/reins/update/status') {
        statusCalls += 1
        return jsonResponse(statusPayload)
      }
      if (url === '/api/reins/update/check' && init?.method === 'POST') {
        checkCalls += 1
        // Host writes update-check.signal and returns 202 before supervisor polls the signal.
        return jsonResponse({ accepted: true }, 202)
      }
      return new Response('not found', { status: 404 })
    })

    const source = new ReinsUpdateSource({ fetchImpl: fetchMock })
    try {
      // Flush initial probe.
      await vi.advanceTimersByTimeAsync(0)
      expect(source.store.getSnapshot().available).toBe(true)
      expect(statusCalls).toBe(1)

      render(
        <ReinsUpdateRow
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          checkNow={() => source.checkNow()}
          openDialog={() => { source.openDialog() }}
        />,
      )
      const checkBtn = screen.getByRole('button', { name: '检查更新' })
      expect(checkBtn.hasAttribute('disabled')).toBe(false)

      // Single click triggers POST /check; status file is still stale idle.
      fireEvent.click(checkBtn)
      await vi.advanceTimersByTimeAsync(0)
      expect(checkCalls).toBe(1)
      expect(source.store.getSnapshot().checking).toBe(true)
      expect(screen.getByText('正在检查更新…')).toBeTruthy()
      expect(screen.getByRole('button', { name: '检查更新' }).hasAttribute('disabled')).toBe(true)

      // Even if a poll happens at 250ms while supervisor is still catching up, checking stays active
      // and keeps fast polling (1.5s) instead of reverting to 30s idle polling.
      await vi.advanceTimersByTimeAsync(250)
      expect(statusCalls).toBe(2)
      expect(source.store.getSnapshot().checking).toBe(true)

      // Supervisor picks up the signal and begins checking, then downloads, then stages ready.
      statusPayload = {
        ...statusPayload,
        phase: 'checking',
        updatedAt: '2026-12-18T05:00:00.200Z',
      }
      await vi.advanceTimersByTimeAsync(1_500)
      expect(statusCalls).toBe(3)
      expect(source.store.getSnapshot().checking).toBe(true)
      expect(source.store.getSnapshot().status?.phase).toBe('checking')

      statusPayload = {
        phase: 'downloading',
        currentVersion: 'v1.4.6',
        targetVersion: 'v1.4.7',
        percent: 55,
        checkedAt: '2026-12-18T05:00:00.200Z',
        updatedAt: '2026-12-18T05:00:01.000Z',
        tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
      }
      await vi.advanceTimersByTimeAsync(1_500)
      expect(source.store.getSnapshot().checking).toBe(false)
      expect(screen.getByText('正在后台静默下载新版本 v1.4.7（55%）…')).toBeTruthy()

      statusPayload = {
        ...statusPayload,
        phase: 'ready',
        percent: 100,
        updatedAt: '2026-12-18T05:00:02.000Z',
      }
      await vi.advanceTimersByTimeAsync(1_500)
      expect(screen.getByRole('button', { name: '安装并重启' })).toBeTruthy()
      expect(checkCalls).toBe(1)
    } finally {
      source.dispose()
    }
  })

  it('clears checking when a fast up-to-date check advances checkedAt and ignores synthetic updatedAt drift', async () => {
    vi.useFakeTimers()
    let tick = 0
    let completedCheckedAt: string | undefined
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/reins/update/status') {
        tick += 1
        return jsonResponse({
          phase: 'idle',
          currentVersion: 'v1.4.7',
          ...(completedCheckedAt !== undefined ? { checkedAt: completedCheckedAt } : {}),
          // Simulates Host fallback synthesizing updatedAt on every GET before update-state.json exists.
          updatedAt: `2026-12-18T05:00:00.${String(tick).padStart(3, '0')}Z`,
          tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
        })
      }
      if (url === '/api/reins/update/check' && init?.method === 'POST') {
        return jsonResponse({ accepted: true }, 202)
      }
      return new Response('not found', { status: 404 })
    })

    const source = new ReinsUpdateSource({ fetchImpl: fetchMock })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(source.store.getSnapshot().available).toBe(true)

      await source.checkNow()
      expect(source.store.getSnapshot().checking).toBe(true)

      // Synthetic updatedAt changes while checkedAt is still undefined -> stay checking.
      await vi.advanceTimersByTimeAsync(250)
      expect(source.store.getSnapshot().checking).toBe(true)

      // Supervisor completes an up-to-date check and stamps checkedAt -> checking clears immediately.
      completedCheckedAt = '2026-12-18T05:00:01.000Z'
      await vi.advanceTimersByTimeAsync(1_500)
      expect(source.store.getSnapshot().checking).toBe(false)
    } finally {
      source.dispose()
    }
  })

  it('hides stale error diagnostics while retrying checkNow and expires pending checking after timeout', async () => {
    vi.useFakeTimers()
    const staleError: ReinsUpdateStatusResponse = {
      phase: 'error',
      currentVersion: 'v1.4.6',
      checkedAt: '2026-12-18T04:00:00.000Z',
      updatedAt: '2026-12-18T04:00:00.000Z',
      error: 'Temporary network timeout',
      tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
    }
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/reins/update/status') return jsonResponse(staleError)
      if (url === '/api/reins/update/check' && init?.method === 'POST') return jsonResponse({ accepted: true }, 202)
      return new Response('not found', { status: 404 })
    })

    const source = new ReinsUpdateSource({ fetchImpl: fetchMock })
    try {
      await vi.advanceTimersByTimeAsync(0)
      render(
        <ReinsUpdateRow
          {...globalProps}
          t={t}
          useReinsUpdate={makeUseStore(source)}
          checkNow={() => source.checkNow()}
          openDialog={() => { source.openDialog() }}
        />,
      )
      expect(document.querySelector('[data-reins-update-error-detail]')?.textContent).toBe('Temporary network timeout')

      fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(source.store.getSnapshot().checking).toBe(true)
      expect(screen.getByText('正在检查更新…')).toBeTruthy()
      expect(document.querySelector('[data-reins-update-error-detail]')).toBeNull()

      // Stale error with unchanged checkedAt during the grace window stays checking.
      await vi.advanceTimersByTimeAsync(250)
      expect(source.store.getSnapshot().checking).toBe(true)

      // If supervisor never acknowledges before the 5s deadline, checking clears cleanly.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(source.store.getSnapshot().checking).toBe(false)
      expect(document.querySelector('[data-reins-update-error-detail]')?.textContent).toBe('Temporary network timeout')
    } finally {
      source.dispose()
    }
  })
})
