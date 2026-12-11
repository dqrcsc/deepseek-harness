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
  useResource: (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource'],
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
})
