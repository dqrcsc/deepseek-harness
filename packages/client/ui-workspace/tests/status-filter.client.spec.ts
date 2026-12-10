import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import {
  filterFlatByStatus,
  filterGroupsByStatus,
  matchesSessionStatusFilter,
  summarizeSessionStatuses,
  type GroupNode,
  type SessionNode,
} from '../src/client/tree.ts'

function makeNode(overrides: Partial<SessionNode> & { id: SessionId }): SessionNode {
  return {
    title: 'Session',
    blank: false,
    running: false,
    runningSubagentCount: 0,
    completed: false,
    failed: false,
    pinned: false,
    archived: false,
    updatedAt: 1,
    ...overrides,
  }
}

describe('workspace status filter helpers', () => {
  it('matches sessions by operational status filter', () => {
    const attention = makeNode({ id: SessionId('a'), pendingInteraction: 'approval' })
    const runningSub = makeNode({ id: SessionId('b'), runningSubagentCount: 1 })
    const unread = makeNode({ id: SessionId('c'), completed: true })
    const idle = makeNode({ id: SessionId('d') })

    expect(matchesSessionStatusFilter(idle, 'all')).toBe(true)
    expect(matchesSessionStatusFilter(attention, 'attention')).toBe(true)
    expect(matchesSessionStatusFilter(idle, 'attention')).toBe(false)
    expect(matchesSessionStatusFilter(runningSub, 'running')).toBe(true)
    expect(matchesSessionStatusFilter(idle, 'running')).toBe(false)
    expect(matchesSessionStatusFilter(unread, 'unread')).toBe(true)
    expect(matchesSessionStatusFilter(idle, 'unread')).toBe(false)
  })

  it('summarizes attention, running, and unread counts while excluding blank, subagent, and trashed rows', () => {
    const s1 = SessionId('s1')
    const s2 = SessionId('s2')
    const s3 = SessionId('s3')
    const sTrashed = SessionId('s-trashed')
    const sSub = SessionId('s-sub')
    const list: SessionListState = {
      phase: 'ready',
      ids: [s1, s2, s3, sTrashed, sSub],
      byId: {
        [s1]: { id: s1, title: 'A', blank: false, running: true, updatedAt: 1, retainedBy: {} } as SessionListState['byId'][SessionId],
        [s2]: { id: s2, title: 'B', blank: false, running: false, updatedAt: 2, retainedBy: {} } as SessionListState['byId'][SessionId],
        [s3]: { id: s3, title: '', blank: true, running: false, updatedAt: 3, retainedBy: { mainView: 1 } } as SessionListState['byId'][SessionId],
        [sTrashed]: { id: sTrashed, title: 'T', blank: false, running: true, updatedAt: 4, retainedBy: {} } as SessionListState['byId'][SessionId],
        [sSub]: { id: sSub, title: 'Sub', blank: false, running: true, origin: 'subagent', updatedAt: 5, retainedBy: {} } as SessionListState['byId'][SessionId],
      },
      projectionsBySession: {},
    }
    const statuses: SessionStatusSnapshot = new Map([
      [s1, { running: true, pendingInteraction: { key: 'k1', kind: 'question', sessionId: s1 } as never, completionUnread: false, completionFailed: false }],
      [s2, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [sTrashed, { running: true, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
    ])

    expect(summarizeSessionStatuses(list, statuses, {
      archivedSessionIds: [],
      trashedSessionIds: [sTrashed],
      archivedFilter: 'default',
    })).toEqual({ attention: 1, running: 1, unread: 1 })
  })

  it('filters groups and flat lists while dropping empty groups under active filters', () => {
    const n1 = makeNode({ id: SessionId('n1'), pendingInteraction: 'plan-review' })
    const n2 = makeNode({ id: SessionId('n2'), running: true })
    const blank = makeNode({ id: SessionId('blank'), blank: true })
    const groups: GroupNode[] = [
      {
        key: 'ws-1',
        workspaceId: undefined,
        cwd: '/tmp/a',
        createdAt: 1,
        label: 'A',
        sessionCount: 2,
        expanded: false,
        containsCurrent: false,
        sessions: [blank, n1],
      },
      {
        key: 'ws-2',
        workspaceId: undefined,
        cwd: '/tmp/b',
        createdAt: 2,
        label: 'B',
        sessionCount: 1,
        expanded: true,
        containsCurrent: false,
        sessions: [n2],
      },
    ]

    const attentionGroups = filterGroupsByStatus(groups, 'attention')
    expect(attentionGroups).toHaveLength(1)
    expect(attentionGroups[0]?.key).toBe('ws-1')
    expect(attentionGroups[0]?.expanded).toBe(true)
    expect(attentionGroups[0]?.sessions.map(s => s.id)).toEqual([n1.id])

    expect(filterFlatByStatus([blank, n1, n2], 'running').map(s => s.id)).toEqual([n2.id])
    expect(filterFlatByStatus([blank, n1, n2], 'all')).toHaveLength(3)
  })
})
