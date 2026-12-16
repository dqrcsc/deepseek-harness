import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { underArchivedSession } from '../src/archived-session-gate.ts'
import { createServiceBackedSession, installSessionReadTestServices } from './test-remote.ts'

function sid(id: string): SessionId {
  return brandString<SessionId>(id)
}

function makeHeader(id: string, extras: Partial<SessionHeader> = {}): SessionHeader {
  return {
    id: sid(id),
    version: SESSION_FORMAT_VERSION,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    cwd: '/workspace',
    ...extras,
  }
}

async function setupDeleteTest(headers: SessionHeader[], trashed: SessionId[], ownedIds = new Set<SessionId>()) {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)

  const stored = new Map(headers.map(header => [header.id, header]))
  const deletedFromPersistence: SessionId[] = []
  const deletedFromCache: SessionId[] = []
  const purgedFromWorkspace: SessionId[] = []
  const removedEvents: SessionId[] = []
  const deletingEvents: SessionId[] = []
  const trashedList = [...trashed]

  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => {
      const header = stored.get(id)
      return header === undefined ? undefined : { header, revision: 'rev' }
    },
    list: async () => [...stored.values()].map(header => ({ header, revision: 'rev' })),
    delete: async (id: SessionId) => {
      if (ownedIds.has(id)) throw new SessionAlreadyOwnedError(id)
      deletedFromPersistence.push(id)
      return stored.delete(id)
    },
  } as never)

  ctx.provide('sessionProjectionCache', {
    delete: async (id: SessionId) => { deletedFromCache.push(id) },
  } as never)

  ctx.provide('workspaceRegistry', {
    archivedSessionIds: [],
    get trashedSessionIds() { return trashedList },
    list: () => [],
    get: () => undefined,
    purgeSession: async (id: SessionId) => {
      purgedFromWorkspace.push(id)
      const idx = trashedList.indexOf(id)
      if (idx !== -1) trashedList.splice(idx, 1)
    },
  } as never)

  ctx.on('api-session/removed', (id) => { removedEvents.push(id) })
  ctx.on('workspace/session-deleting', ({ sessionId }) => { deletingEvents.push(sessionId) })

  const agents = new ApiSessionAgentController(ctx)
  const disposeAgent = vi.spyOn(agents, 'disposeAgent').mockResolvedValue(undefined)
  const controller = new SessionCommandController(ctx, agents, '/workspace')

  return {
    ctx,
    controller,
    disposeAgent,
    stored,
    trashedList,
    deletedFromPersistence,
    deletedFromCache,
    purgedFromWorkspace,
    removedEvents,
    deletingEvents,
  }
}

describe('Session delete and emptyTrash commands', () => {
  it('refuses permanent deletion when a session is not in trash', async () => {
    const h = await setupDeleteTest([makeHeader('active-1')], [])
    try {
      await expect(h.controller.delete({ sessionId: sid('active-1') })).rejects.toMatchObject({
        code: 'session/not-trashed',
      })
      expect(h.deletedFromPersistence).toEqual([])
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('cascade-deletes subagent descendants bottom-up while preserving independent forks', async () => {
    const root = makeHeader('root')
    const sub1 = makeHeader('sub-1', { origin: 'subagent', parentSession: root.id })
    const subGrand = makeHeader('sub-grand', { origin: 'subagent', parentSession: sub1.id })
    const fork = makeHeader('fork-1', { parentSession: root.id, isSeeded: true })

    const h = await setupDeleteTest([root, sub1, subGrand, fork], [root.id])
    try {
      const result = await h.controller.delete({ sessionId: root.id })

      expect(result.deletedSessionIds).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.deletedFromPersistence).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.deletedFromCache).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.purgedFromWorkspace).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.deletingEvents).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.removedEvents).toEqual([subGrand.id, sub1.id, root.id])
      expect(h.stored.has(fork.id)).toBe(true)
      expect(h.trashedList).toEqual([])
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('empties trash and reports partial failures when one session is writer-held', async () => {
    const s1 = makeHeader('trash-1')
    const s2 = makeHeader('trash-locked')
    const s3 = makeHeader('trash-3')

    const h = await setupDeleteTest([s1, s2, s3], [s1.id, s2.id, s3.id], new Set([s2.id]))
    try {
      const result = await h.controller.emptyTrash()

      expect(result.deletedSessionIds).toEqual([s1.id, s3.id])
      expect(result.failed).toEqual([
        expect.objectContaining({ sessionId: s2.id, code: 'session/writer-held' }),
      ])
      expect(h.trashedList).toEqual([s2.id])
      expect(h.stored.has(s2.id)).toBe(true)
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('gates trashed sessions and their subagent descendants in ArchivedSessionGate', async () => {
    const h = await setupDeleteTest([], [sid('trashed-root')])
    try {
      const rootSession = await createServiceBackedSession(h.ctx, sid('trashed-root'), { cwd: '/workspace' })
      const childSession = await createServiceBackedSession(h.ctx, sid('trashed-child'), {
        cwd: '/workspace', origin: 'subagent', parentSession: rootSession.id,
      })
      const forkSession = await createServiceBackedSession(h.ctx, sid('independent-fork'), {
        cwd: '/workspace', parentSession: rootSession.id,
      })
      expect(underArchivedSession(h.ctx, { id: rootSession.id, session: rootSession } as never)).toBe(true)
      expect(underArchivedSession(h.ctx, { id: childSession.id, session: childSession } as never)).toBe(true)
      expect(underArchivedSession(h.ctx, { id: forkSession.id, session: forkSession } as never)).toBe(false)
    } finally {
      await h.ctx.fiber.dispose()
    }
  })
})
