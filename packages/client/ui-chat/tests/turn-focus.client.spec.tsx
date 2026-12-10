// @vitest-environment jsdom
import type { ConversationNode, RunningToolCall, TodoItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyToolStage, deriveTurnFocus } from '../src/client/chat/turn-focus.ts'
import { TurnFocusBar, type TurnFocusBarProps } from '../src/client/chat/TurnFocusBar.tsx'

afterEach(() => { cleanup() })

function toolResultNode(seq: number, name: string, args: Record<string, unknown>, isError = false): ConversationNode {
  return {
    kind: 'tool-result',
    seq,
    time: seq * 1000,
    callId: `call-${String(seq)}`,
    name,
    args: PartialArguments.fromObject(args),
    call: { name, argsRaw: JSON.stringify(args) },
    callTime: seq * 1000,
    content: [],
    isError,
    subCalls: [],
  }
}

describe('WP3 TurnFocusBar & semantic focus aggregation', () => {
  it('condenses a long multi-tool turn without todo_write into readable grouped stages and expands details', () => {
    expect(classifyToolStage('read_file')).toBe('reading')
    expect(classifyToolStage('bash')).toBe('analyzing')
    expect(classifyToolStage('write_file')).toBe('authoring')
    expect(classifyToolStage('web_search')).toBe('researching')
    expect(classifyToolStage('todo_write')).toBe('planning')

    const nodes: ConversationNode[] = [
      { kind: 'user', seq: 1, time: 1000, content: [{ type: 'text', text: '做一份 Q4 分析 PPT' }], source: { kind: 'user' } } as never,
      toolResultNode(2, 'read_file', { path: '/data/q4_sales.csv' }),
      toolResultNode(3, 'read_file', { path: '/data/q4_cost.csv' }),
      toolResultNode(4, 'grep', { pattern: '华东区' }),
      toolResultNode(5, 'bash', { command: 'python3 scripts/analyze_q4.py' }),
      toolResultNode(6, 'bash', { command: 'python3 scripts/plot_charts.py' }),
      toolResultNode(7, 'write_file', { path: '/work/q4_outline.md' }),
    ]
    const runningCalls: RunningToolCall[] = [
      {
        phase: 'start',
        callId: 'call-8',
        name: 'bash',
        turn: 1,
        step: 3,
        time: 8000,
        args: PartialArguments.fromObject({ command: 'python3 scripts/build_deck.py' }),
        argsRaw: JSON.stringify({ command: 'python3 scripts/build_deck.py' }),
        subCalls: [],
      },
    ]

    const summary = deriveTurnFocus({ running: true, todos: undefined, nodes, runningCalls })
    expect(summary).toBeDefined()
    expect(summary?.mode).toBe('phases')
    expect(summary?.totalToolCalls).toBe(7)
    expect(summary?.stages.map(s => [s.stage, s.count])).toEqual([
      ['reading', 3],
      ['analyzing', 2],
      ['authoring', 1],
      ['analyzing', 1],
    ])
    expect(summary?.activeStage?.latestTarget).toBe('build_deck.py')

    const t: TurnFocusBarProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`
    render(<TurnFocusBar running todos={undefined} nodes={nodes} runningCalls={runningCalls} t={t} />)

    const toggle = screen.getByRole('button')
    expect(toggle.textContent).toContain('focus.stage.analyzing · build_deck.py')
    expect(toggle.textContent).toContain('focus.toolCalls{"count":"7"}')

    fireEvent.click(toggle)
    expect(screen.getByText('focus.stagesTitle')).toBeDefined()
    expect(screen.getAllByText('focus.stage.reading').length).toBeGreaterThan(0)
  })

  it('prioritizes in_progress todo item as headline with completed/total ratio when todo_write is present', () => {
    const todos: TodoItem[] = [
      { content: '清洗销售明细数据', status: 'completed' },
      { content: '校验各区域同比数据', status: 'in_progress' },
      { content: '生成汇报 PPT 文稿', status: 'pending' },
    ]
    const t: TurnFocusBarProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`
    render(<TurnFocusBar running todos={todos} nodes={[]} runningCalls={[]} t={t} />)

    const toggle = screen.getByRole('button')
    expect(toggle.textContent).toContain('1/3')
    expect(toggle.textContent).toContain('校验各区域同比数据')

    fireEvent.click(toggle)
    expect(screen.getByText('focus.checklistTitle')).toBeDefined()
    expect(screen.getByText('清洗销售明细数据')).toBeDefined()
    expect(screen.getByText('生成汇报 PPT 文稿')).toBeDefined()
  })
})
