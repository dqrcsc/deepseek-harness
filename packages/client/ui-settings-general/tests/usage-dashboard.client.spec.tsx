/** @vitest-environment jsdom */
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UsageDashboardPage } from '../src/client/UsageDashboardPage.tsx'
import { UsageDashboardSource } from '../src/client/usage-source.ts'
import { zh } from '../src/client/locales.ts'
import type {
  ClientDailyUsageReport,
  ClientUsageBreakdownReport,
  ClientUsageGroupBy,
  ClientUsageSessionDetailReport,
} from '../src/usage.ts'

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
    const snap = useSyncExternalStore(
      listener => source.subscribe(listener),
      () => source.getSnapshot(),
      () => source.getSnapshot(),
    )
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

function makeBreakdownReport(params: {
  readonly days?: number
  readonly scope?: 'all' | 'conversation' | 'auxiliary'
  readonly groupBy?: ClientUsageGroupBy
  readonly date?: string | null
  readonly matchedCount?: number
  readonly limit?: number
  readonly offset?: number
}): ClientUsageBreakdownReport {
  const days = params.days ?? 30
  const scope = params.scope ?? 'all'
  const groupBy = params.groupBy ?? 'task'
  const date = params.date ?? null
  const limit = params.limit ?? 50
  const offset = params.offset ?? 0
  const matchedCount = params.matchedCount ?? 2

  return {
    days,
    date,
    scope,
    tzOffset: -480,
    todayKey: '2026-12-12',
    groupBy,
    sort: 'totalTokens',
    backfillStatus: 'completed',
    totalCount: Math.max(2, matchedCount),
    matchedCount,
    limit,
    offset,
    filteredTotals: {
      requests: 15,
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
    facets: {
      workspaces: [
        { id: 'ws-alpha', label: 'Alpha Core', count: 1, totalTokens: 14_000 },
        { id: 'ws-beta', label: 'Beta Ops', count: 1, totalTokens: 6_000 },
      ],
      models: [
        { id: 'deepseek-official/deepseek-reasoner', label: 'deepseek-official / deepseek-reasoner', count: 1, totalTokens: 14_000 },
        { id: 'openai/gpt-5.4', label: 'openai / gpt-5.4', count: 1, totalTokens: 6_000 },
      ],
      kinds: [
        { id: 'session', label: 'session', count: 1, totalTokens: 14_000 },
        { id: 'schedule', label: 'schedule', count: 1, totalTokens: 6_000 },
      ],
    },
    items: [
      {
        id: groupBy === 'task' ? 'session:sess-main' : 'sess-main',
        groupKind: 'session',
        title: '重构用量统计面板',
        primarySessionId: 'sess-main',
        primarySessionOpenable: true,
        workspaceId: 'ws-alpha',
        workspaceTitle: 'Alpha Core',
        workspacePath: '/repo/alpha',
        scheduleId: null,
        scheduleTitle: null,
        scheduleStatus: null,
        origin: null,
        parentSessionId: null,
        sessionCount: 2,
        subagentCount: 1,
        sidechatCount: 0,
        lastActiveAt: Date.parse('2026-12-12T08:30:00Z'),
        requests: 10,
        inputTokens: 2_500,
        outputTokens: 1_500,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        reasoningTokens: 400,
        totalInputTokens: 12_500,
        totalTokens: 14_000,
        cacheHitRate: 10_000 / 12_500,
        failovers: 0,
        models: [
          {
            provider: 'deepseek-official',
            model: 'deepseek-reasoner',
            requests: 10,
            inputTokens: 2_500,
            outputTokens: 1_500,
            cacheReadTokens: 10_000,
            cacheWriteTokens: 0,
            reasoningTokens: 400,
            totalInputTokens: 12_500,
            totalTokens: 14_000,
            cacheHitRate: 10_000 / 12_500,
            failovers: 0,
          },
        ],
        purposes: [
          {
            purpose: 'conversation',
            group: 'conversation',
            requests: 9,
            inputTokens: 2_300,
            outputTokens: 1_400,
            cacheReadTokens: 10_000,
            cacheWriteTokens: 0,
            reasoningTokens: 400,
            totalInputTokens: 12_300,
            totalTokens: 13_700,
            cacheHitRate: 10_000 / 12_300,
            failovers: 0,
          },
          {
            purpose: 'memory-extract',
            group: 'auxiliary',
            requests: 1,
            inputTokens: 200,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalInputTokens: 200,
            totalTokens: 300,
            cacheHitRate: 0,
            failovers: 0,
          },
        ],
        sessions: [
          {
            sessionId: 'sess-main',
            title: '重构用量统计面板',
            origin: null,
            parentSessionId: null,
            workspaceId: 'ws-alpha',
            workspaceTitle: 'Alpha Core',
            scheduleId: null,
            scheduleTitle: null,
            openable: true,
            lastActiveAt: Date.parse('2026-12-12T08:30:00Z'),
            requests: 7,
            inputTokens: 1_800,
            outputTokens: 1_000,
            cacheReadTokens: 8_000,
            cacheWriteTokens: 0,
            reasoningTokens: 300,
            totalInputTokens: 9_800,
            totalTokens: 10_800,
            cacheHitRate: 8_000 / 9_800,
            failovers: 0,
            models: [],
            purposes: [],
          },
          {
            sessionId: 'sess-sub',
            title: '核对接口契约',
            origin: 'subagent',
            parentSessionId: 'sess-main',
            workspaceId: 'ws-alpha',
            workspaceTitle: 'Alpha Core',
            scheduleId: null,
            scheduleTitle: null,
            openable: true,
            lastActiveAt: Date.parse('2026-12-12T08:25:00Z'),
            requests: 3,
            inputTokens: 700,
            outputTokens: 500,
            cacheReadTokens: 2_000,
            cacheWriteTokens: 0,
            reasoningTokens: 100,
            totalInputTokens: 2_700,
            totalTokens: 3_200,
            cacheHitRate: 2_000 / 2_700,
            failovers: 0,
            models: [],
            purposes: [],
          },
        ],
      },
      {
        id: groupBy === 'task' ? 'schedule:sched-daily' : 'sess-sched-1',
        groupKind: 'schedule',
        title: '每日日报汇总',
        primarySessionId: 'sess-sched-1',
        primarySessionOpenable: true,
        workspaceId: 'ws-beta',
        workspaceTitle: 'Beta Ops',
        workspacePath: '/repo/beta',
        scheduleId: 'sched-daily',
        scheduleTitle: '每日日报汇总',
        scheduleStatus: 'active',
        origin: null,
        parentSessionId: null,
        sessionCount: 1,
        subagentCount: 0,
        sidechatCount: 0,
        lastActiveAt: Date.parse('2026-12-11T09:00:00Z'),
        requests: 5,
        inputTokens: 1_500,
        outputTokens: 500,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 0,
        reasoningTokens: 200,
        totalInputTokens: 5_500,
        totalTokens: 6_000,
        cacheHitRate: 4_000 / 5_500,
        failovers: 1,
        models: [
          {
            provider: 'openai',
            model: 'gpt-5.4',
            requests: 5,
            inputTokens: 1_500,
            outputTokens: 500,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 0,
            reasoningTokens: 200,
            totalInputTokens: 5_500,
            totalTokens: 6_000,
            cacheHitRate: 4_000 / 5_500,
            failovers: 1,
          },
        ],
        purposes: [],
        sessions: [
          {
            sessionId: 'sess-sched-1',
            title: '每日日报 #1',
            origin: null,
            parentSessionId: null,
            workspaceId: 'ws-beta',
            workspaceTitle: 'Beta Ops',
            scheduleId: 'sched-daily',
            scheduleTitle: '每日日报汇总',
            openable: true,
            lastActiveAt: Date.parse('2026-12-11T09:00:00Z'),
            requests: 5,
            inputTokens: 1_500,
            outputTokens: 500,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 0,
            reasoningTokens: 200,
            totalInputTokens: 5_500,
            totalTokens: 6_000,
            cacheHitRate: 4_000 / 5_500,
            failovers: 1,
            models: [],
            purposes: [],
          },
        ],
      },
    ],
  }
}

function makeSessionDetail(sessionId: string): ClientUsageSessionDetailReport {
  return {
    sessionId,
    title: sessionId === 'sess-sub' ? '核对接口契约' : '重构用量统计面板',
    origin: sessionId === 'sess-sub' ? 'subagent' : null,
    parentSessionId: sessionId === 'sess-sub' ? 'sess-main' : null,
    workspaceId: 'ws-alpha',
    workspaceTitle: 'Alpha Core',
    scheduleId: null,
    scheduleTitle: null,
    scheduleStatus: null,
    openable: true,
    available: true,
    days: 30,
    date: null,
    tzOffset: -480,
    truncated: false,
    turns: [
      {
        turn: 1,
        startedAt: Date.parse('2026-12-12T08:00:00Z'),
        promptPreview: '请检查 usageBreakdown 接口与前端筛选交互',
        steps: 3,
        toolCalls: 4,
        requests: 3,
        inputTokens: 900,
        outputTokens: 400,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 0,
        reasoningTokens: 150,
        totalInputTokens: 4_900,
        totalTokens: 5_300,
        cacheHitRate: 4_000 / 4_900,
        failovers: 0,
        models: [
          {
            provider: 'deepseek-official',
            model: 'deepseek-reasoner',
            requests: 3,
            inputTokens: 900,
            outputTokens: 400,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 0,
            reasoningTokens: 150,
            totalInputTokens: 4_900,
            totalTokens: 5_300,
            cacheHitRate: 4_000 / 4_900,
            failovers: 0,
          },
        ],
      },
    ],
    byModel: [],
    byPurpose: [],
    totals: {
      requests: 3,
      inputTokens: 900,
      outputTokens: 400,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 0,
      reasoningTokens: 150,
      totalInputTokens: 4_900,
      totalTokens: 5_300,
      cacheHitRate: 4_000 / 4_900,
      failovers: 0,
    },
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
      if (parsed.pathname === '/api/models.usageBreakdown') {
        const groupBy = (parsed.searchParams.get('groupBy') ?? 'task') as ClientUsageGroupBy
        return new Response(JSON.stringify(makeBreakdownReport({ days, scope, groupBy })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(makeReport(days, scope)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const source = new UsageDashboardSource({
      fetchImpl: fetchMock,
      baseUri: 'http://127.0.0.1:3180/',
      getTimezoneOffset: () => -480,
    })

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        close={() => {}}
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
      fetchImpl: fetchMock,
      baseUri: 'http://127.0.0.1:3180/',
    })

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        close={() => {}}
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
      const payload = parsed.pathname === '/api/models.usageBreakdown'
        ? makeBreakdownReport({ days })
        : makeReport(days, 'all')
      return Promise.resolve(new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }
    globalThis.fetch = strictBrowserFetch
    const source = new UsageDashboardSource({
      baseUri: 'http://127.0.0.1:3180/',
      getTimezoneOffset: () => -480,
    })

    try {
      await source.load()
      expect(callCount).toBe(2)
      expect(source.store.getSnapshot().status).toBe('ready')
      expect(source.store.getSnapshot().report?.totals.totalTokens).toBe(20_000)
      expect(source.store.getSnapshot().breakdownStatus).toBe('ready')
      expect(source.store.getSnapshot().breakdown?.items).toHaveLength(2)
    } finally {
      source.dispose()
      globalThis.fetch = originalFetch
    }
  })

  it('supports Task -> Session search, facet filtering, day lock, linked-session expansion, lazy turn details, pagination, and open-session jump', async () => {
    const requestedUrls: string[] = []
    const openedSessions: string[] = []
    let failNextBreakdown = false

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(urlStr)
      const parsed = new URL(urlStr)
      const days = Number(parsed.searchParams.get('days') ?? '30')
      const scope = (parsed.searchParams.get('scope') ?? 'all') as 'all' | 'conversation' | 'auxiliary'

      if (parsed.pathname === '/api/models.usageBreakdown') {
        if (failNextBreakdown) {
          failNextBreakdown = false
          return new Response('server error', { status: 500 })
        }
        const groupBy = (parsed.searchParams.get('groupBy') ?? 'task') as ClientUsageGroupBy
        const date = parsed.searchParams.get('date')
        const limit = Number(parsed.searchParams.get('limit') ?? '20')
        const offset = Number(parsed.searchParams.get('offset') ?? '0')
        return new Response(JSON.stringify(makeBreakdownReport({
          days,
          scope,
          groupBy,
          date,
          matchedCount: 65,
          limit,
          offset,
        })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      if (parsed.pathname === '/api/models.usageSessionDetail') {
        const sessionId = parsed.searchParams.get('sessionId') ?? 'sess-main'
        return new Response(JSON.stringify(makeSessionDetail(sessionId)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      return new Response(JSON.stringify(makeReport(days, scope)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const source = new UsageDashboardSource({
      fetchImpl: fetchMock,
      baseUri: 'http://127.0.0.1:3180/',
      getTimezoneOffset: () => -480,
      searchDebounceMs: 10,
    })

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        close={() => {}}
        useUsage={makeHook(source.store)}
        onRefresh={() => { void source.load() }}
        onSelectDays={(days) => { source.setDays(days) }}
        onSelectScope={(scope) => { source.setScope(scope) }}
        onSelectDate={(date) => { source.selectDate(date) }}
        onChangeDateLock={(date) => { source.setBreakdownDateLock(date) }}
        onChangeGroupBy={(groupBy) => { source.setGroupBy(groupBy) }}
        onChangeSearch={(q) => { source.setSearchQuery(q) }}
        onChangeWorkspace={(ws) => { source.setWorkspaceFilter(ws) }}
        onChangeKind={(kind) => { source.setKindFilter(kind) }}
        onChangeModel={(model) => { source.setModelFilter(model) }}
        onChangeSort={(sort) => { source.setSortBy(sort) }}
        onResetBreakdownFilters={() => { source.resetBreakdownFilters() }}
        onChangeBreakdownPage={(page) => { source.setBreakdownPage(page) }}
        onRetryBreakdown={() => { void source.loadBreakdown() }}
        onLoadSessionDetail={(sid, force) => { void source.loadSessionDetail(sid, force) }}
        onOpenSession={(sid) => { openedSessions.push(sid) }}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-usage-breakdown-table]')).not.toBeNull()
    })
    expect(container.querySelector('[data-usage-breakdown-summary]')?.textContent).toContain('65/65')

    // Lock the selected day from the daily detail strip and verify date query + clearable chip.
    fireEvent.click(container.querySelector('[data-usage-lock-day="2026-12-12"]')!)
    await waitFor(() => {
      expect(container.querySelector('[data-usage-date-lock-chip="2026-12-12"]')).not.toBeNull()
      expect(requestedUrls.some(url => url.includes('/api/models.usageBreakdown') && url.includes('date=2026-12-12'))).toBe(true)
    })
    fireEvent.click(container.querySelector('[data-usage-date-lock-chip="2026-12-12"]')!)
    await waitFor(() => {
      expect(container.querySelector('[data-usage-date-lock-chip]')).toBeNull()
    })

    // Expand multi-session task row, inspect linked sessions, and lazily load subagent turn details.
    fireEvent.click(container.querySelector('[data-usage-expand="session:sess-main"]')!)
    expect(container.querySelector('[data-usage-linked-session="sess-main"]')).not.toBeNull()
    expect(container.querySelector('[data-usage-linked-session="sess-sub"]')).not.toBeNull()

    fireEvent.click(container.querySelector('[data-usage-view-turns="sess-sub"]')!)
    await waitFor(() => {
      expect(container.querySelector('[data-usage-turns="sess-sub"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-turn-row="1"]')?.textContent).toContain('请检查 usageBreakdown 接口与前端筛选交互')
    })

    // One-click jump to session from primary row action button.
    fireEvent.click(container.querySelector('[data-usage-breakdown-row="session:sess-main"] [data-usage-open-session="sess-main"]')!)
    expect(openedSessions).toEqual(['sess-main'])

    // Search + workspace/kind/model/sort filters + reset.
    fireEvent.change(container.querySelector('[data-usage-search]')!, { target: { value: '日报' } })
    await waitFor(() => {
      expect(requestedUrls.some(url => url.includes('q=%E6%97%A5%E6%8A%A5'))).toBe(true)
    })

    fireEvent.change(container.querySelector('[data-usage-filter-workspace]')!, { target: { value: 'ws-alpha' } })
    fireEvent.change(container.querySelector('[data-usage-filter-kind]')!, { target: { value: 'schedule' } })
    fireEvent.change(container.querySelector('[data-usage-filter-model]')!, { target: { value: 'openai/gpt-5.4' } })
    fireEvent.change(container.querySelector('[data-usage-sort]')!, { target: { value: 'lastActiveAt' } })
    await waitFor(() => {
      expect(requestedUrls.some(url => url.includes('workspaceId=ws-alpha') && url.includes('kind=schedule') && url.includes('model=openai%2Fgpt-5.4') && url.includes('sort=lastActiveAt'))).toBe(true)
    })

    // Pagination + group switch + breakdown error recovery.
    fireEvent.click(container.querySelector('[data-usage-next-page]')!)
    await waitFor(() => {
      expect(requestedUrls.some(url => url.includes('offset=20'))).toBe(true)
    })

    fireEvent.click(container.querySelector('[data-usage-reset-filters]')!)
    await waitFor(() => {
      expect(source.store.getSnapshot().searchQuery).toBe('')
      expect(source.store.getSnapshot().workspaceFilter).toBe('all')
    })

    failNextBreakdown = true
    fireEvent.click(container.querySelector('[data-usage-group="session"]')!)
    await waitFor(() => {
      expect(container.querySelector('[data-usage-breakdown-error]')).not.toBeNull()
    })
    fireEvent.click(container.querySelector('[data-usage-breakdown-error] button')!)
    await waitFor(() => {
      expect(container.querySelector('[data-usage-breakdown-error]')).toBeNull()
      expect(requestedUrls.some(url => url.includes('groupBy=session'))).toBe(true)
    })

    source.dispose()
  })

  it('dual-displays configured model aliases alongside real provider/model ids across daily and breakdown views and degrades silently on catalog errors', async () => {
    const fetchMock: typeof fetch = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/models.usageDaily')) {
        const base = makeReport(30, 'all')
        const report: ClientDailyUsageReport = {
          ...base,
          byModel: [...base.byModel, ...(base.series[0]?.models ?? [])],
        }
        return new Response(JSON.stringify(report), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/models.usageBreakdown')) {
        return new Response(JSON.stringify(makeBreakdownReport({
          days: 30,
          scope: 'all',
          groupBy: 'task',
          date: null,
          matchedCount: 2,
          limit: 20,
          offset: 0,
        })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/models.usageSessionDetail')) {
        const baseDetail = makeSessionDetail('sess-sched-1')
        const detail: ClientUsageSessionDetailReport = {
          ...baseDetail,
          turns: baseDetail.turns.map(turn => ({
            ...turn,
            models: turn.models.map(m => ({ ...m, provider: 'openai', model: 'gpt-5.4' })),
          })),
        }
        return new Response(JSON.stringify(detail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(null, { status: 404 })
    })

    let aliasName = '主力写作'
    let failCatalog = false
    const source = new UsageDashboardSource({
      fetchImpl: fetchMock,
      baseUri: 'http://localhost:3000/',
      getTimezoneOffset: () => -480,
      searchDebounceMs: 0,
      fetchCatalog: async () => {
        if (failCatalog) throw new Error('catalog unavailable')
        return {
          ok: true as const,
          value: {
            groups: [
              {
                id: 'openai',
                name: 'OpenAI',
                models: [{ id: 'gpt-5.4', name: aliasName }],
              },
              {
                id: 'deepseek-official',
                name: 'DeepSeek',
                models: [{ id: 'deepseek-reasoner', name: 'deepseek-reasoner' }],
              },
            ],
          },
        }
      },
    })
    const useUsage = makeHook(source.store)

    const { container } = render(
      <UsageDashboardPage
        {...globalProps}
        close={() => {}}
        useUsage={useUsage}
        onRefresh={() => { void source.load() }}
        onSelectDays={(days) => { source.setDays(days) }}
        onSelectScope={(scope) => { source.setScope(scope) }}
        onSelectDate={(date) => { source.selectDate(date) }}
        onChangeDateLock={(date) => { source.setBreakdownDateLock(date) }}
        onChangeGroupBy={(groupBy) => { source.setGroupBy(groupBy) }}
        onChangeSearch={(q) => { source.setSearchQuery(q) }}
        onChangeWorkspace={(ws) => { source.setWorkspaceFilter(ws) }}
        onChangeKind={(kind) => { source.setKindFilter(kind) }}
        onChangeModel={(model) => { source.setModelFilter(model) }}
        onChangeSort={(sort) => { source.setSortBy(sort) }}
        onResetBreakdownFilters={() => { source.resetBreakdownFilters() }}
        onChangeBreakdownPage={(page) => { source.setBreakdownPage(page) }}
        onRetryBreakdown={() => { void source.loadBreakdown() }}
        onLoadSessionDetail={(sid, force) => { void source.loadSessionDetail(sid, force) }}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-usage-models-card]')?.textContent).toContain('主力写作')
      expect(container.querySelector('[data-usage-breakdown-table]')).not.toBeNull()
    })
    const modelsCard = container.querySelector('[data-usage-models-card]')!
    expect(modelsCard.textContent).toContain('openai / gpt-5.4')
    expect(modelsCard.textContent).toContain('deepseek-official / deepseek-reasoner')

    // Model filter option displays alias alongside real route while preserving raw route value.
    const modelSelect = container.querySelector<HTMLSelectElement>('[data-usage-filter-model]')!
    const openaiOption = [...modelSelect.options].find(opt => opt.value === 'openai/gpt-5.4')
    expect(openaiOption?.textContent).toContain('主力写作 (openai/gpt-5.4)')

    // Expand aliased task row (auto-loads its single session's turns) and verify chips + turn table dual display.
    fireEvent.click(container.querySelector('[data-usage-expand="schedule:sched-daily"]')!)
    expect(container.querySelector('[data-usage-breakdown-detail="schedule:sched-daily"]')?.textContent).toContain('主力写作 (openai/gpt-5.4)')
    await waitFor(() => {
      const turnRow = container.querySelector('[data-usage-turn-row="1"]')
      expect(turnRow?.textContent).toContain('主力写作')
      expect(turnRow?.textContent).toContain('openai / gpt-5.4')
    })

    // Unaliased task row shows real provider/model without duplicate alias text.
    expect(container.querySelector('[data-usage-breakdown-row="session:sess-main"]')?.textContent).toContain('deepseek-official/deepseek-reasoner')

    // Refreshing catalog updates labels live, and failures never clobber or crash the dashboard.
    aliasName = '方案精修'
    await source.refreshModelLabels()
    await waitFor(() => {
      expect(container.querySelector('[data-usage-models-card]')?.textContent).toContain('方案精修')
    })

    failCatalog = true
    await source.refreshModelLabels()
    expect(source.store.getSnapshot().status).toBe('ready')
    expect(container.querySelector('[data-usage-models-card]')?.textContent).toContain('方案精修')

    source.dispose()
  })
})
