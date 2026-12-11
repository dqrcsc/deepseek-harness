import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  analyzeMemoryTidyDeterministic,
  applyMemoryTidyDecisions,
  type MemoryTidyMutator,
} from '../src/tidy.ts'
import type { MemoryId, MemoryRecord } from '../src/types.ts'

function record(
  id: string,
  content: string,
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  return {
    id: brandString<MemoryId>(id),
    content,
    category: 'preference',
    scope: { kind: 'global' },
    source: { kind: 'auto', sessionId: brandString<SessionId>('s1') },
    status: 'active',
    pinned: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('Memory Tidy engine (WP3)', () => {
  it('groups near-duplicates, flags opposing-polarity conflicts, and identifies stale unpinned entries', () => {
    const nowMs = Date.parse('2026-12-11T00:00:00.000Z')
    const items: MemoryRecord[] = [
      record('m-dup-1', '汇报 PPT 优先使用高管一页纸结论先行结构'),
      record('m-dup-2', '汇报 PPT 优先采用高管一页纸结论先行结构并附图表'),
      record('m-conf-1', '数据分析报告总是输出详细完整的底层明细表', { category: 'preference' }),
      record('m-conf-2', '数据分析报告不要输出底层明细表，仅保留精简结论', { category: 'preference' }),
      record('m-stale', '2026年8月临时大促看板地址为 demo-v1', {
        category: 'fact',
        updatedAt: '2026-08-01T00:00:00.000Z',
      }),
      record('m-pinned-old', '公司财年从每年 4 月开始计算', {
        category: 'fact',
        pinned: true,
        updatedAt: '2025-01-01T00:00:00.000Z',
      }),
    ]

    const proposals = analyzeMemoryTidyDeterministic(items, { nowMs, staleDays: 60 })
    const merge = proposals.find(p => p.kind === 'merge')
    const conflict = proposals.find(p => p.kind === 'conflict')
    const archive = proposals.find(p => p.kind === 'archive')

    expect(merge?.sourceIds).toEqual(['m-dup-1', 'm-dup-2'])
    expect(conflict?.sourceIds).toEqual(['m-conf-1', 'm-conf-2'])
    expect(archive?.sourceIds).toEqual(['m-stale'])
    // Pinned old facts must never be suggested for archival.
    expect(proposals.some(p => p.sourceIds.includes(brandString<MemoryId>('m-pinned-old')))).toBe(false)
  })

  it('applies only confirmed decisions and blocks sensitive credentials during merge', async () => {
    const update = vi.fn(async () => ({}))
    const del = vi.fn(async () => ({ deleted: true }))
    const mutator: MemoryTidyMutator = { update, delete: del }

    const result = await applyMemoryTidyDecisions(mutator, [
      {
        kind: 'merge',
        keepId: brandString<MemoryId>('m-dup-1'),
        dropIds: [brandString<MemoryId>('m-dup-2')],
        mergedContent: '汇报 PPT 优先结论先行结构并附关键图表',
      },
      {
        kind: 'merge',
        keepId: brandString<MemoryId>('m-secret'),
        dropIds: [],
        mergedContent: 'API key sk-1234567890abcdef1234567890abcdef',
      },
      {
        kind: 'conflict',
        keepId: brandString<MemoryId>('m-conf-2'),
        dropId: brandString<MemoryId>('m-conf-1'),
      },
      {
        kind: 'archive',
        id: brandString<MemoryId>('m-stale'),
        mode: 'pause',
      },
    ])

    expect(result).toEqual({ merged: 1, resolvedConflicts: 1, archived: 1, skipped: 1 })
    expect(update).toHaveBeenCalledWith({
      id: 'm-dup-1',
      patch: { content: '汇报 PPT 优先结论先行结构并附关键图表' },
    })
    expect(del).toHaveBeenCalledWith({ id: 'm-dup-2' })
    expect(del).toHaveBeenCalledWith({ id: 'm-conf-1' })
    expect(update).toHaveBeenCalledWith({
      id: 'm-stale',
      patch: { status: 'paused' },
    })
  })
})
