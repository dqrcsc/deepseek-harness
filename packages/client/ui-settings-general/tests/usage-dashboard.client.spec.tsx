/** @vitest-environment jsdom */
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UsageDashboardPage } from '../src/client/UsageDashboardPage.tsx'
import { UsageDashboardSource } from '../src/client/usage-source.ts'
import { zh } from '../src/client/locales.ts'
import type { ClientDailyUsageReport } from '../src/usage.ts'

afterEach(() => {
  cleanup()
})

const zhDictionary: Readonly<Record<string, string>> = zh

function t(key: string, params?: Readonly<Record<string, unknown>>): string {
  let text = zhDictionary[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    }
  }
  return text
}

const unusedHook = (() => { throw new Error('unused in usage dashboard client test') }) as never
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

function makeHook<T>(source: HostObservable<T>) {
  return function useBound<R>(selector: (state: T) => R): R {
    const snap = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
    return selector(snap)
  }
}

function makeReport(days: number, scope: 'all' | 'conversation' | 'auxiliary'): ClientDailyUsageReport {
  return {
    days,
    scope,
    tzOffset: -480,
    todayKey: '2026-12-12',
    backfillStatus: 'completed',
    today: {
      requests: scope === 'auxiliary' ? 2 : 5,
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 8_500,
      cacheWriteTokens: 0,
      reasoningTokens: 200,
      totalInputTokens: 9_500,
      totalTokens: 10_000,
      cacheHitRate: 8_500 / 9_500,
      failovers: 0,
      vs7dAvgRatio: 0.2,
      trailing7dAvgTokens: 8_333,
    },
    totals: {
      requests: scope === 'auxiliary' ? 4 : 15,
      inputTokens: 4_000,
      outputTokens: 2_000,
      cacheReadTokens: 14_000,
      cacheWriteTokens: 0,
      reasoningTokens: 600,
      totalInputTokens: 18_000,
      totalTokens: 20_000,
      cacheHitRate: 14_000 / 18_000,
      failovers: 1,
    },
    activity: {
      activeDays: 2,
      currentStreakDays: 2,
      peakDay: { date: '2026-12-11', totalTokens: 10_000 },
    },
    series: [
      {
        date: '2026-12-11',
        requests: 10,
        inputTokens: 3_000,
        outputTokens: 1_500,
        cacheReadTokens: 5_500,
        cacheWriteTokens: 0,
        reasoningTokens: 400,
        totalInputTokens: 8_500,
        totalTokens: 10_000,
        cacheHitRate: 5_500 / 8_500,
        failovers: 1,
        models: [
          {
            provider: 'openai',
            model: 'gpt-5.4',
            requests: 10,
            inputTokens: 3_000,
            outputTokens: 1_500,
            cacheReadTokens: 5_500,
            cacheWriteTokens: 0,
            reasoningTokens: 400,
            totalInputTokens: 8_500,
            totalTokens: 10_000,
            cacheHitRate: 5_500 / 8_500,
            failovers: 1,
          },
        ],
      },
      {
        date: '2026-12-12',
        requests: 5,
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 8_500,
        cacheWriteTokens: 0,
        reasoningTokens: 200,
        totalInputTokens: 9_500,
        totalTokens: 10_000,
        cacheHitRate: 8_500 / 9_500,
        failovers: 0,
        models: [
          {
            provider: 'deepseek-official',
            model: 'deepseek-reasoner',
            requests: 5,
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 8_500,
            cacheWriteTokens: 0,
            reasoningTokens: 200,
            totalInputTokens: 9_500,
            totalTokens: 10_000,
            cacheHitRate: 8_500 / 9_500,
            failovers: 0,
          },
        ],
      },
    ],
    byModel: [
      {
        provider: 'deepseek-official',
        model: 'deepseek-reasoner',
        requests: 5,
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 8_500,
        cacheWriteTokens: 0,
        reasoningTokens: 200,
        totalInputTokens: 9_500,
        totalTokens: 10_000,
        cacheHitRate: 8_500 / 9_500,
        failovers: 0,
      },
    ],
    byPurpose: [
      {
        purpose: 'conversation',
        group: 'conversation',
        requests: 13,
        inputTokens: 3_500,
        outputTokens: 1_800,
        cacheReadTokens: 14_000,
        cacheWriteTokens: 0,
        reasoningTokens: 600,
        totalInputTokens: 17_500,
        totalTokens: 19_300,
        cacheHitRate: 14_000 / 17_500,
        failovers: 1,
      },
      {
        purpose: 'memory-extract',
        group: 'auxiliary',
        requests: 2,
        inputTokens: 500,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalInputTokens: 500,
        totalTokens: 700,
        cacheHitRate: 0,
        failovers: 0,
      },
    ],
  }
}

describe('UsageDashboardPage', () => {
  it('loads daily usage with local tzOffset, switches window and scope, and drills down when clicking a bar', async () => {
    const requestedUrls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(urlStr)
      const parsed = new URL(urlStr)
      const days = Number(parsed.searchParams.get('days') ?? '30')
      const scope = (parsed.searchParams.get('scope') ?? 'all') as 'all' | 'conversation' | 'auxiliary'
      return new Response(JSON.stringify(makeReport(days, scope)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const source = new UsageDashboardSource({
      fetchImpl: fetchMock as typeof fetch,
      baseUri: 'http://127.0.0.1:3180/',
      getTimezoneOffset: () => -480,
    })

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        useUsage={makeHook(source.store)}
        onRefresh={() => { void source.load() }}
        onSelectDays={(days) => { source.setDays(days) }}
        onSelectScope={(scope) => { source.setScope(scope) }}
        onSelectDate={(date) => { source.selectDate(date) }}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-usage-chart-card]')).not.toBeNull()
    })

    expect(requestedUrls[0]).toContain('days=30')
    expect(requestedUrls[0]).toContain('tzOffset=-480')
    expect(requestedUrls[0]).toContain('scope=all')
    expect(container.querySelector('[data-usage-day-detail="2026-12-12"]')).not.toBeNull()
    expect(container.querySelector('[data-usage-purpose-card]')).not.toBeNull()
    expect(container.textContent).toContain('deepseek-official / deepseek-reasoner')

    // Click an earlier bar to inspect its per-day models.
    const bar11 = container.querySelector('[data-usage-bar="2026-12-11"]')
    expect(bar11).not.toBeNull()
    fireEvent.click(bar11!)
    expect(container.querySelector('[data-usage-day-detail="2026-12-11"]')).not.toBeNull()
    expect(container.querySelector('[data-usage-day-detail="2026-12-11"]')?.textContent).toContain('openai / gpt-5.4')

    // Switch window to 7d and scope to auxiliary.
    fireEvent.click(container.querySelector('[data-usage-window="7"]')!)
    await waitFor(() => {
      expect(requestedUrls.some(url => url.includes('days=7'))).toBe(true)
    })

    fireEvent.click(container.querySelector('[data-usage-scope="auxiliary"]')!)
    await waitFor(() => {
      expect(requestedUrls.some(url => url.includes('scope=auxiliary'))).toBe(true)
    })
    source.dispose()
  })

  it('renders unavailable state cleanly when the host endpoint returns 404', async () => {
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }))
    const source = new UsageDashboardSource({
      fetchImpl: fetchMock as typeof fetch,
      baseUri: 'http://127.0.0.1:3180/',
    })

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        useUsage={makeHook(source.store)}
        onRefresh={() => { void source.load() }}
        onSelectDays={(days) => { source.setDays(days) }}
        onSelectScope={(scope) => { source.setScope(scope) }}
        onSelectDate={(date) => { source.selectDate(date) }}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-usage-unavailable]')).not.toBeNull()
    })
    source.dispose()
  })

  it('binds globalThis.fetch to globalThis so real browsers do not throw Illegal invocation', async () => {
    const originalFetch = globalThis.fetch
    let callCount = 0
    const strictBrowserFetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      callCount += 1
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsed = new URL(urlStr)
      const days = Number(parsed.searchParams.get('days') ?? '30')
      return Promise.resolve(new Response(JSON.stringify(makeReport(days, 'all')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }
    globalThis.fetch = strictBrowserFetch as typeof fetch
    const source = new UsageDashboardSource({
      baseUri: 'http://127.0.0.1:3180/',
      getTimezoneOffset: () => -480,
    })

    try {
      await source.load()
      expect(callCount).toBe(1)
      expect(source.store.getSnapshot().status).toBe('ready')
      expect(source.store.getSnapshot().report?.totals.totalTokens).toBe(20_000)
    } finally {
      source.dispose()
      globalThis.fetch = originalFetch
    }
  })
})
