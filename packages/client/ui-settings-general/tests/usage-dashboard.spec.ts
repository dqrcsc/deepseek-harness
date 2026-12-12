import { describe, expect, it } from 'vitest'
import {
  computeChartScale,
  formatCompactTokens,
  formatPercent,
  formatSignedDeltaPercent,
  parseDailyUsageReport,
  selectDefaultUsageDate,
  serializeDailyUsageCsv,
  serializeDailyUsageJson,
  type ClientDailyUsageReport,
} from '../src/usage.ts'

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
})
