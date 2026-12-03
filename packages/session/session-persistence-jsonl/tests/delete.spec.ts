import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '../src/index.ts'
import { sessionDir } from '../src/format.ts'

function makeHeader(id: string, cwd?: string): SessionHeader {
  return {
    id: SessionId(id),
    version: SESSION_FORMAT_VERSION,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    ...(cwd === undefined ? {} : { cwd }),
  }
}

function makeEvent(seq: number): SessionEvent {
  return {
    type: 'session/title',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { title: `Event ${seq}`, source: { kind: 'user' }, messageSeqs: [] },
  }
}

describe('JsonlSessionPersistence.delete', () => {
  it('deletes a stored session directory, emits session-persistence/deleted, and is idempotent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-delete-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(JsonlPersistence, { root })

    const deletedEvents: SessionId[] = []
    ctx.on('session-persistence/deleted', (id) => { deletedEvents.push(id) })

    const id = SessionId('sess-delete-me')
    const cwd = '/tmp/project-a'
    const handle = await ctx.sessionPersistence.create(makeHeader(id, cwd))
    await handle.append([makeEvent(0)])
    await handle.flush()
    await handle.close()

    const dir = sessionDir(root, cwd, id)
    expect((await stat(dir)).isDirectory()).toBe(true)

    expect(await ctx.sessionPersistence.delete(id)).toBe(true)
    expect(deletedEvents).toEqual([id])
    expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(await ctx.sessionPersistence.list()).toEqual([])
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })

    // Second delete is idempotent and emits no duplicate event.
    expect(await ctx.sessionPersistence.delete(id)).toBe(false)
    expect(deletedEvents).toEqual([id])
  })

  it('refuses deletion with SessionAlreadyOwnedError while a write handle is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-delete-owned-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(JsonlPersistence, { root })

    const id = SessionId('sess-active-writer')
    const handle = await ctx.sessionPersistence.create(makeHeader(id, '/tmp/project-b'))
    await handle.append([makeEvent(0)])
    await handle.flush()

    await expect(ctx.sessionPersistence.delete(id)).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()

    await handle.close()
    expect(await ctx.sessionPersistence.delete(id)).toBe(true)
    expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
  })
})
