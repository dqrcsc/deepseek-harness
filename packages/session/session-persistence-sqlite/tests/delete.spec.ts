import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import * as SqlitePersistence from '../src/index.ts'

function makeHeader(id: string, extras: Partial<SessionHeader> = {}): SessionHeader {
  return {
    id: SessionId(id),
    version: SESSION_FORMAT_VERSION,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    cwd: '/tmp/sqlite-delete-project',
    ...extras,
  }
}

function makeTitleEvent(seq: number, title: string): SessionEvent {
  return {
    type: 'session/title',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { title, source: { kind: 'user' }, messageSeqs: [] },
  }
}

describe('SqliteSessionPersistence.delete', () => {
  it('deletes a standalone session and its orphan segments, emitting session-persistence/deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-delete-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(SqlitePersistence, { root, coldAfterDays: 0 })

    const deletedEvents: SessionId[] = []
    ctx.on('session-persistence/deleted', (id) => { deletedEvents.push(id) })

    const id = SessionId('sqlite-delete-one')
    const writer = await ctx.sessionPersistence.create(makeHeader(id))
    await writer.append([makeTitleEvent(0, 'Hello'), makeTitleEvent(1, 'World')])
    await writer.flush()
    await writer.close()

    expect(await ctx.sessionPersistence.delete(id)).toBe(true)
    expect(deletedEvents).toEqual([id])
    expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(await ctx.sessionPersistence.list()).toEqual([])

    const db = new DatabaseSync(join(root, '.segments', 'sessions.sqlite'))
    try {
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) AS n FROM segments').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) AS n FROM events').get()).toEqual({ n: 0 })
    } finally {
      db.close()
    }

    // Idempotent second call
    expect(await ctx.sessionPersistence.delete(id)).toBe(false)
    expect(deletedEvents).toEqual([id])
  })

  it('preserves shared ancestor segments when deleting a parent that has an independent fork', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-delete-fork-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(SqlitePersistence, { root, coldAfterDays: 0 })

    const parentId = SessionId('sqlite-parent')
    const forkId = SessionId('sqlite-fork')
    const parentEvents = [makeTitleEvent(0, 'Base'), makeTitleEvent(1, 'Parent')]
    const parentWriter = await ctx.sessionPersistence.create(makeHeader(parentId))
    await parentWriter.append(parentEvents)
    await parentWriter.flush()
    await parentWriter.close()

    const forkHeader = makeHeader(forkId, {
      parentSession: parentId,
      isSeeded: true,
    })
    const seedEnd: SessionEvent = {
      type: 'session/end-seed',
      seq: SessionSeq(2),
      time: 1_700_000_000_002,
      data: { inherited: true },
    }
    const forkOwn = makeTitleEvent(3, 'Forked')
    const forkWriter = await ctx.sessionPersistence.create(forkHeader, {
      inheritedEventCount: SessionLogOffset(2),
      parentSource: {
        sessionId: parentId,
        endSeq: SessionLogOffset(2),
        events: [...parentEvents, seedEnd, forkOwn],
      },
    })
    await forkWriter.flush()
    await forkWriter.close()

    // Delete parent — fork must remain completely readable with its inherited prefix!
    expect(await ctx.sessionPersistence.delete(parentId)).toBe(true)
    expect(await ctx.sessionPersistence.stat(parentId)).toBeUndefined()

    const forkReader = await ctx.sessionPersistence.open(forkId, 'read')
    try {
      const read = await forkReader.read()
      expect(read.events).toHaveLength(4)
      expect(read.events[0]).toEqual(parentEvents[0])
      expect(read.events[3]).toEqual(forkOwn)
    } finally {
      await forkReader.close()
    }

    // Now delete the fork — both fork and now-unreferenced parent segments are reclaimed!
    expect(await ctx.sessionPersistence.delete(forkId)).toBe(true)
    const db = new DatabaseSync(join(root, '.segments', 'sessions.sqlite'))
    try {
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) AS n FROM segments').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) AS n FROM events').get()).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })

  it('refuses deletion while a write handle is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-delete-owned-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(SqlitePersistence, { root, coldAfterDays: 0 })

    const id = SessionId('sqlite-active')
    const writer = await ctx.sessionPersistence.create(makeHeader(id))
    await writer.append([makeTitleEvent(0, 'Active')])
    await writer.flush()

    await expect(ctx.sessionPersistence.delete(id)).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await writer.close()
    expect(await ctx.sessionPersistence.delete(id)).toBe(true)
  })
})
