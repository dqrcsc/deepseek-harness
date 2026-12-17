import { describe, expect, it } from 'vitest'
import {
  computeChartScale,
  formatCompactDateTime,
  formatCompactTokens,
  formatPercent,
  formatSignedDeltaPercent,
  parseDailyUsageReport,
  parseUsageBreakdownReport,
  parseUsageSessionDetailReport,
  selectDefaultUsageDate,
  serializeDailyUsageCsv,
  serializeDailyUsageJson,
  serializeUsageBreakdownCsv,
  serializeUsageBreakdownJson,
  type ClientDailyUsageReport,
  type ClientUsageBreakdownReport,
  type ClientUsageSessionDetailReport,
} from '../src/usage.ts'
import {
  buildModelLabelMap,
  formatDualModelInline,
  formatDualModelKeyInline,
  resolveModelAlias,
} from '../src/model-display.ts'

function sampleReport(): ClientDailyUsageReport {
  return {
    days: 7,
    scope: 'all',
    tzOffset: -480,
    todayKey: '2026-12-12',
    backfillStatus: 'completed',
    today: {
      requests: 4,
      inputTokens: 1_200,
      outputTokens: 800,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      reasoningTokens: 300,
      totalInputTokens: 9_200,
      totalTokens: 10_000,
      cacheHitRate: 8_000 / 9_200,
      failovers: 0,
      vs7dAvgRatio: 0.25,
      trailing7dAvgTokens: 8_000,
    },
    totals: {
      requests: 12,
      inputTokens: 3_000,
      outputTokens: 2_000,
      cacheReadTokens: 15_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 600,
      totalInputTokens: 19_000,
      totalTokens: 21_000,
      cacheHitRate: 15_000 / 19_000,
      failovers: 1,
    },
    activity: {
      activeDays: 2,
      currentStreakDays: 2,
      peakDay: { date: '2026-12-11', totalTokens: 11_000 },
    },
    series: [
      {
        date: '2026-12-11',
        requests: 8,
        inputTokens: 1_800,
        outputTokens: 1_200,
        cacheReadTokens: 7_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 300,
        totalInputTokens: 9_800,
        totalTokens: 11_000,
        cacheHitRate: 7_000 / 9_800,
        failovers: 1,
        models: [
          {
            provider: 'deepseek-official',
            model: 'deepseek-reasoner',
            requests: 8,
            inputTokens: 1_800,
            outputTokens: 1_200,
            cacheReadTokens: 7_000,
            cacheWriteTokens: 1_000,
            reasoningTokens: 300,
            totalInputTokens: 9_800,
            totalTokens: 11_000,
            cacheHitRate: 7_000 / 9_800,
            failovers: 1,
          },
        ],
      },
      {
        date: '2026-12-12',
        requests: 4,
        inputTokens: 1_200,
        outputTokens: 800,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        reasoningTokens: 300,
        totalInputTokens: 9_200,
        totalTokens: 10_000,
        cacheHitRate: 8_000 / 9_200,
        failovers: 0,
        models: [],
      },
    ],
    byModel: [
      {
        provider: 'deepseek-official',
        model: 'deepseek-reasoner',
        requests: 12,
        inputTokens: 3_000,
        outputTokens: 2_000,
        cacheReadTokens: 15_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 600,
        totalInputTokens: 19_000,
        totalTokens: 21_000,
        cacheHitRate: 15_000 / 19_000,
        failovers: 1,
      },
    ],
    byPurpose: [
      {
        purpose: 'conversation',
        group: 'conversation',
        requests: 10,
        inputTokens: 2_500,
        outputTokens: 1_800,
        cacheReadTokens: 15_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 600,
        totalInputTokens: 18_500,
        totalTokens: 20_300,
        cacheHitRate: 15_000 / 18_500,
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

describe('daily usage pure parsing, formatting, scaling, and export', () => {
  it('validates untrusted daily usage payloads and recomputes canonical disjoint totals', () => {
    const parsed = parseDailyUsageReport(sampleReport())
    expect(parsed).toBeDefined()
    expect(parsed?.totals.totalInputTokens).toBe(19_000)
    expect(parsed?.totals.totalTokens).toBe(21_000)
    expect(parsed?.series).toHaveLength(2)

    expect(parseDailyUsageReport(null)).toBeUndefined()
    expect(parseDailyUsageReport({ days: 7 })).toBeUndefined()
    expect(parseDailyUsageReport({ ...sampleReport(), todayKey: 'bad-date' })).toBeUndefined()
  })

  it('formats compact tokens, percentages, signed deltas, nice chart scales, and default date selection', () => {
    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(850)).toBe('850')
    expect(formatCompactTokens(1_540)).toBe('1.5K')
    expect(formatCompactTokens(125_000)).toBe('125K')
    expect(formatCompactTokens(2_450_000)).toBe('2.5M')
    expect(formatCompactTokens(1_250_000_000)).toBe('1.25B')

    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(0.842)).toBe('84%')
    expect(formatPercent(0.056)).toBe('5.6%')
    expect(formatSignedDeltaPercent(0.25)).toBe('+25%')
    expect(formatSignedDeltaPercent(-0.12)).toBe('-12%')
    expect(formatSignedDeltaPercent(null)).toBeNull()

    const scale = computeChartScale(11_000)
    expect(scale.maxValue).toBeGreaterThanOrEqual(11_000)
    expect(scale.ticks).toHaveLength(4)
    expect(scale.ticks[0]).toBe(0)
    expect(scale.ticks[3]).toBe(scale.maxValue)

    expect(selectDefaultUsageDate(sampleReport())).toBe('2026-12-12')
  })

  it('serializes UTF-8 BOM CSV and pretty JSON exports cleanly', () => {
    const report = sampleReport()
    const csv = serializeDailyUsageCsv(report)
    expect(csv.startsWith('\uFEFFdate,requests,input_tokens,')).toBe(true)
    expect(csv).toContain('2026-12-11,8,1800,7000,1000,9800,1200,300,11000,0.7143,1,deepseek-official/deepseek-reasoner')
    expect(csv).toContain('2026-12-12,4,1200,8000,0,9200,800,300,10000,0.8696,0,')

    const json = serializeDailyUsageJson(report)
    expect(JSON.parse(json)).toEqual(report)
  })

  it('parses breakdown and session-detail payloads, formats timestamps, and exports breakdown CSV/JSON', () => {
    const breakdownInput: ClientUsageBreakdownReport = {
      days: 30,
      date: '2026-12-12',
      scope: 'all',
      tzOffset: -480,
      todayKey: '2026-12-12',
      groupBy: 'task',
      sort: 'totalTokens',
      backfillStatus: 'completed',
      totalCount: 2,
      matchedCount: 1,
      limit: 50,
      offset: 0,
      filteredTotals: {
        requests: 6,
        inputTokens: 1_500,
        outputTokens: 500,
        cacheReadTokens: 3_000,
        cacheWriteTokens: 0,
        reasoningTokens: 200,
        totalInputTokens: 4_500,
        totalTokens: 5_000,
        cacheHitRate: 3_000 / 4_500,
        failovers: 1,
      },
      facets: {
        workspaces: [{ id: 'ws-1', label: 'Core', count: 1, totalTokens: 5_000 }],
        models: [{ id: 'deepseek/deepseek-chat', label: 'deepseek / deepseek-chat', count: 1, totalTokens: 5_000 }],
        kinds: [{ id: 'session', label: 'session', count: 1, totalTokens: 5_000 }],
      },
      items: [
        {
          id: 'session:sess-1',
          groupKind: 'session',
          title: 'Ship "v1.4.4", analytics',
          primarySessionId: 'sess-1',
          primarySessionOpenable: true,
          workspaceId: 'ws-1',
          workspaceTitle: 'Core',
          workspacePath: '/repo/core',
          scheduleId: null,
          scheduleTitle: null,
          scheduleStatus: null,
          origin: null,
          parentSessionId: null,
          sessionCount: 2,
          subagentCount: 1,
          sidechatCount: 0,
          lastActiveAt: Date.parse('2026-12-12T08:30:00Z'),
          requests: 6,
          inputTokens: 1_500,
          outputTokens: 500,
          cacheReadTokens: 3_000,
          cacheWriteTokens: 0,
          reasoningTokens: 200,
          totalInputTokens: 4_500,
          totalTokens: 5_000,
          cacheHitRate: 3_000 / 4_500,
          failovers: 1,
          models: [
            {
              provider: 'deepseek',
              model: 'deepseek-chat',
              requests: 6,
              inputTokens: 1_500,
              outputTokens: 500,
              cacheReadTokens: 3_000,
              cacheWriteTokens: 0,
              reasoningTokens: 200,
              totalInputTokens: 4_500,
              totalTokens: 5_000,
              cacheHitRate: 3_000 / 4_500,
              failovers: 1,
            },
          ],
          purposes: [],
          sessions: [
            {
              sessionId: 'sess-1',
              title: 'Ship "v1.4.4", analytics',
              origin: null,
              parentSessionId: null,
              workspaceId: 'ws-1',
              workspaceTitle: 'Core',
              scheduleId: null,
              scheduleTitle: null,
              openable: true,
              lastActiveAt: Date.parse('2026-12-12T08:30:00Z'),
              requests: 6,
              inputTokens: 1_500,
              outputTokens: 500,
              cacheReadTokens: 3_000,
              cacheWriteTokens: 0,
              reasoningTokens: 200,
              totalInputTokens: 4_500,
              totalTokens: 5_000,
              cacheHitRate: 3_000 / 4_500,
              failovers: 1,
              models: [],
              purposes: [],
            },
          ],
        },
      ],
    }

    const parsedBreakdown = parseUsageBreakdownReport(breakdownInput)
    expect(parsedBreakdown).toBeDefined()
    expect(parsedBreakdown?.items).toHaveLength(1)
    expect(parsedBreakdown?.items[0]?.sessions).toHaveLength(1)
    expect(parseUsageBreakdownReport(null)).toBeUndefined()
    expect(parseUsageBreakdownReport({ days: 7, todayKey: 'invalid' })).toBeUndefined()

    const detailInput: ClientUsageSessionDetailReport = {
      sessionId: 'sess-1',
      title: 'Ship analytics',
      origin: null,
      parentSessionId: null,
      workspaceId: 'ws-1',
      workspaceTitle: 'Core',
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
          promptPreview: 'Add task breakdown',
          steps: 2,
          toolCalls: 3,
          requests: 2,
          inputTokens: 500,
          outputTokens: 200,
          cacheReadTokens: 1_000,
          cacheWriteTokens: 0,
          reasoningTokens: 50,
          totalInputTokens: 1_500,
          totalTokens: 1_700,
          cacheHitRate: 1_000 / 1_500,
          failovers: 0,
          models: [],
        },
      ],
      byModel: [],
      byPurpose: [],
      totals: breakdownInput.filteredTotals,
    }
    const parsedDetail = parseUsageSessionDetailReport(detailInput)
    expect(parsedDetail?.turns).toHaveLength(1)
    expect(parsedDetail?.turns[0]?.promptPreview).toBe('Add task breakdown')
    expect(parseUsageSessionDetailReport({ sessionId: '' })).toBeUndefined()

    expect(formatCompactDateTime(null)).toBe('—')
    expect(formatCompactDateTime(0)).toBe('—')
    expect(formatCompactDateTime(Date.parse('2026-12-12T08:30:00Z'))).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/u)

    const csv = serializeUsageBreakdownCsv(parsedBreakdown!)
    expect(csv.startsWith('\uFEFFgroup_kind,title,id,primary_session_id,')).toBe(true)
    expect(csv).toContain('session,"Ship ""v1.4.4"", analytics",session:sess-1,sess-1,Core,,2,1,0,6,1500,3000,0,4500,500,200,5000,0.6667,1,deepseek/deepseek-chat,2026-12-12T08:30:00.000Z')
    expect(JSON.parse(serializeUsageBreakdownJson(parsedBreakdown!))).toEqual(parsedBreakdown)

    const labels = buildModelLabelMap([
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-chat', name: '日常主力' }],
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        models: [
          { id: 'anthropic/claude-sonnet-4', name: '方案审校' },
          { id: 'openai/gpt-5', name: 'openai/gpt-5' },
        ],
      },
    ])
    expect(resolveModelAlias(labels, 'deepseek', 'deepseek-chat')).toBe('日常主力')
    expect(resolveModelAlias(labels, 'openrouter', 'openai/gpt-5')).toBeUndefined()
    expect(formatDualModelInline(labels, 'deepseek', 'deepseek-chat')).toBe('日常主力 (deepseek / deepseek-chat)')
    expect(formatDualModelInline(labels, 'openrouter', 'openai/gpt-5')).toBe('openrouter / openai/gpt-5')
    expect(formatDualModelKeyInline(labels, 'openrouter/anthropic/claude-sonnet-4')).toBe('方案审校 (openrouter/anthropic/claude-sonnet-4)')
    expect(formatDualModelKeyInline(labels, 'openrouter/openai/gpt-5')).toBe('openrouter/openai/gpt-5')

    const deepSeekLabels = buildModelLabelMap([
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-reasoner', name: '深度推理' }],
      },
    ])
    const aliasedDailyCsv = serializeDailyUsageCsv(sampleReport(), deepSeekLabels)
    expect(aliasedDailyCsv).toContain('top_model,top_model_alias')
    expect(aliasedDailyCsv).toContain('deepseek-official/deepseek-reasoner,深度推理')

    const aliasedDailyJson = JSON.parse(serializeDailyUsageJson(sampleReport(), deepSeekLabels)) as {
      byModel: { modelAlias?: string }[]
      series: { models: { modelAlias?: string }[] }[]
    }
    expect(aliasedDailyJson.byModel[0]?.modelAlias).toBe('深度推理')
    expect(aliasedDailyJson.series[0]?.models[0]?.modelAlias).toBe('深度推理')

    const aliasedBreakdownCsv = serializeUsageBreakdownCsv(parsedBreakdown!, labels)
    expect(aliasedBreakdownCsv).toContain('last_active_at,top_model_alias')
    expect(aliasedBreakdownCsv).toContain('2026-12-12T08:30:00.000Z,日常主力')
    const aliasedBreakdownJson = JSON.parse(serializeUsageBreakdownJson(parsedBreakdown!, labels)) as {
      items: { models: { modelAlias?: string }[] }[]
    }
    expect(aliasedBreakdownJson.items[0]?.models[0]?.modelAlias).toBe('日常主力')
  })
})
