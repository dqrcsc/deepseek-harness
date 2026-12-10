// @vitest-environment jsdom
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueueDock, type QueueDockInjected, type QueueDockProps } from '../src/client/queue/QueueDock.tsx'

afterEach(() => { cleanup() })

const SID = SessionId('sess-queue-wp4')

function makeMessage(id: string, text: string) {
  return {
    id: brandString<MessageId>(id),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: { kind: 'user' as const },
  }
}

function renderDock({
  inbox,
  running = true,
  pendingInteraction = false,
  updateQueue = vi.fn(async () => {}),
}: {
  inbox: InboxState
  running?: boolean
  pendingInteraction?: boolean
  updateQueue?: QueueDockInjected['updateQueue']
}) {
  const sessionStore = createSnapshotStore<SessionSnapshot>({
    sessionId: SID,
    running,
    subagent: null,
    pendingSubmissions: [],
  } as never)
  const statusStore = createSnapshotStore<SessionStatusSnapshot>(
    pendingInteraction
      ? new Map([[SID, {
        running,
        pendingInteraction: { key: 'req-1', kind: 'approval', sessionId: SID } as never,
        completionUnread: false,
        completionFailed: false,
      }]])
      : new Map(),
  )
  const t: QueueDockProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`
  const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
  const useSession: QueueDockProps['useSession'] = selector => selector(sessionStore.getSnapshot())
  const useSessionStatus: QueueDockProps['useSessionStatus'] = selector => selector(statusStore.getSnapshot())
  const props: QueueDockProps = {
    sessionId: SID,
    useSession,
    useSessionStatus,
    useProjection: ((_key: string) => inbox) as never,
    updateQueue,
    notify: vi.fn(),
    loadImage: vi.fn(async () => ''),
    renderFactorySlot: (_name: string, owner: unknown) => <span>{(owner as { text: string }).text}</span>,
    t,
    usePanelInfo,
    useSessions: (() => { throw new Error('unused') }) as SnapshotSelectorHook<SessionListState>,
    useSessionRetainInfo: () => undefined,
    useResource: (() => undefined) as never,
    useWorkspaces: (() => undefined) as never,
    useAccess: () => true,
    useContextMenu: (() => undefined) as never,
    useMobile: () => false,
    useTheme: () => 'light',
    useConversation: (() => undefined) as never,
    useChat: (() => undefined) as never,
    useTrajectory: (() => undefined) as never,
    useInput: (() => undefined) as never,
    inputActions: { setDraft: () => {}, submit: () => {} } as never,
  } as never
  return { ...render(<QueueDock {...props} />), updateQueue }
}

describe('QueueDock WP4 reordering and blocking guardrail', () => {
  it('dispatches reorder up/down actions and disables steer while blocked on approval or question', async () => {
    const updateQueue = vi.fn(async () => {})
    renderDock({
      inbox: {
        'next-step': [],
        'next-turn': [makeMessage('m-1', '第一条'), makeMessage('m-2', '第二条')],
      },
      running: true,
      pendingInteraction: true,
      updateQueue,
    })

    fireEvent.click(screen.getByRole('button', { name: /queue\.count/ }))
    const moveUpButtons = screen.getAllByRole('button', { name: 'queue.moveUp' })
    const moveDownButtons = screen.getAllByRole('button', { name: 'queue.moveDown' })
    expect((moveUpButtons[0] as HTMLButtonElement).disabled).toBe(true)
    expect((moveUpButtons[1] as HTMLButtonElement).disabled).toBe(false)
    expect((moveDownButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((moveDownButtons[1] as HTMLButtonElement).disabled).toBe(true)

    const secondUp = moveUpButtons[1]
    expect(secondUp).toBeDefined()
    if (secondUp !== undefined) await act(async () => { fireEvent.click(secondUp) })
    expect(updateQueue).toHaveBeenCalledWith(brandString<MessageId>('m-2'), { kind: 'reorder', direction: 'up' })

    const firstDown = moveDownButtons[0]
    expect(firstDown).toBeDefined()
    if (firstDown !== undefined) await act(async () => { fireEvent.click(firstDown) })
    expect(updateQueue).toHaveBeenCalledWith(brandString<MessageId>('m-1'), { kind: 'reorder', direction: 'down' })

    const steerButtons = screen.getAllByRole('button', { name: 'queue.steer' })
    expect((steerButtons[0] as HTMLButtonElement).disabled).toBe(true)
    expect((steerButtons[0] as HTMLButtonElement).title).toBe('queue.steer.blocked')
  })
})
