// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ReviewAnnotationItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlanReviewPanel, type PlanReviewPanelProps } from '../src/client/PlanReviewPanel.tsx'

afterEach(() => { cleanup() })

describe('PlanReviewPanel with buffered plan annotations', () => {
  it('shows annotation count on request-changes button and consumes plan notes on dismiss', () => {
    const sid = SessionId('sess-plan-ann')
    const store = createSnapshotStore<readonly ReviewAnnotationItem[]>([
      {
        id: 'ann-1',
        sessionId: sid,
        targetPath: 'call-1',
        targetLabel: 'Q4 方案',
        targetKind: 'plan',
        anchor: { kind: 'text-selection', quote: '直接全量上线' },
        comment: '改为分批灰度',
        status: 'draft',
        createdAt: 1,
      },
      {
        id: 'ann-2',
        sessionId: sid,
        targetPath: '/work/other.md',
        targetLabel: 'other.md',
        targetKind: 'markdown',
        anchor: { kind: 'document' },
        comment: '非计划批注不计入',
        status: 'draft',
        createdAt: 2,
      },
    ])
    const dismiss = vi.fn(async () => {})
    const consumePlanAnnotations = vi.fn()
    const t: PlanReviewPanelProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`

    render(
      <PlanReviewPanel
        pending={{
          key: 'req-1',
          dismiss,
          answer: vi.fn(async () => {}),
          snapshot: () => ({ channel: 'waterfall' }),
        } as never}
        review={{
          id: 'plan-1',
          question: 'Review plan',
          plan: '# Q4 方案\n\n第一阶段内容',
          approve: { label: 'Approve' },
        }}
        t={t}
        renderSlot={(() => null) as never}
        usePlanAnnotations={selector => selector(store.getSnapshot())}
        consumePlanAnnotations={consumePlanAnnotations}
      />,
    )

    const button = screen.getByRole('button', { name: /plan\.discussWithNotes.*"count":"1"/ })
    fireEvent.click(button)
    expect(consumePlanAnnotations).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})
