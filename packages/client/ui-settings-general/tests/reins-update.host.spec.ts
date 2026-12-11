/** Host route tests for Reins self-update status, manual checks, and task-gated restart admission. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REINS_UPDATE_APPLY_PATH,
  REINS_UPDATE_CHECK_PATH,
  REINS_UPDATE_STATUS_PATH,
  readPendingReleasesFromStagedSlot,
  registerReinsUpdateHostRoutes,
} from '../src/reins-update-host.ts'

interface RegisteredRoute {
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

interface MockResponse {
  statusCode: number
  headers: Record<string, string>
  body: string
  setHeader(name: string, value: string): void
  end(chunk?: string): void
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value
    },
    end(chunk?: string) {
      if (chunk !== undefined) res.body += chunk
    },
  }
  return res
}

const tempDirs: string[] = []
function makeRunDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reins-update-host-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function setupHost(options: {
  readonly runDir?: string
  readonly agents?: Array<{
    readonly id: string
    readonly status: string
    readonly inbox: { readonly nextTurn: readonly unknown[]; readonly nextStep: readonly unknown[] }
  }>
  readonly jobs?: Array<{ readonly id: string; readonly status: string }>
}) {
  const ctx = new Context()
  const routes = new Map<string, RegisteredRoute>()
  ctx.provide('webServer')
  ctx.set('webServer', {
    register(route: RegisteredRoute) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  } as never)
  if (options.agents !== undefined) {
    ctx.provide('agents')
    ctx.set('agents', { list: () => options.agents } as never)
  }
  if (options.jobs !== undefined) {
    ctx.provide('jobs')
    ctx.set('jobs', { list: (ownerId?: string) => (ownerId === undefined ? options.jobs : []) } as never)
  }
  registerReinsUpdateHostRoutes(ctx, options.runDir)
  const invoke = async (path: string, method: 'GET' | 'POST') => {
    await new Promise<void>(resolve => setImmediate(resolve))
    const route = routes.get(path)
    if (route === undefined) throw new Error(`Route not registered: ${path}`)
    const res = createMockResponse()
    await route.handler({ method } as IncomingMessage, res as never)
    return {
      status: res.statusCode,
      headers: res.headers,
      json: res.body === '' ? undefined : JSON.parse(res.body) as Record<string, unknown>,
    }
  }
  return { ctx, routes, invoke }
}

describe('Reins update host routes', () => {
  it('registers no routes when REINS_UPDATE_RUN_DIR is absent', async () => {
    const previous = process.env.REINS_UPDATE_RUN_DIR
    delete process.env.REINS_UPDATE_RUN_DIR
    try {
      const { ctx, routes } = setupHost({})
      expect(routes.size).toBe(0)
      await ctx.fiber.dispose()
    } finally {
      if (previous !== undefined) process.env.REINS_UPDATE_RUN_DIR = previous
    }
  })

  it('reports persisted update state alongside live task counts and handles manual check signals', async () => {
    const runDir = makeRunDir()
    writeFileSync(
      join(runDir, 'update-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'ready',
        currentVersion: 'v1.0.9',
        targetVersion: 'v1.1.0',
        percent: 100,
        resolvedSource: 'http://cvm.example.com/reins',
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
      'utf8',
    )

    const { ctx, invoke } = setupHost({
      runDir,
      agents: [
        { id: 'a1', status: 'running', inbox: { nextTurn: ['queued-1'], nextStep: [] } },
        { id: 'a2', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
      ],
      jobs: [
        { id: 'j1', status: 'running' },
        { id: 'j2', status: 'completed' },
      ],
    })

    const status = await invoke(REINS_UPDATE_STATUS_PATH, 'GET')
    expect(status.status).toBe(200)
    expect(status.json).toMatchObject({
      phase: 'ready',
      currentVersion: 'v1.0.9',
      targetVersion: 'v1.1.0',
      tasks: {
        busy: true,
        activeAgentCount: 1,
        queuedMessageCount: 1,
        activeJobCount: 1,
      },
    })

    const badMethod = await invoke(REINS_UPDATE_STATUS_PATH, 'POST')
    expect(badMethod.status).toBe(405)
    expect(badMethod.headers.allow).toBe('GET')

    const check = await invoke(REINS_UPDATE_CHECK_PATH, 'POST')
    expect(check.status).toBe(202)
    expect(existsSync(join(runDir, 'update-check.signal'))).toBe(true)

    await ctx.fiber.dispose()
  })

  it('blocks apply with 409 when active sessions or jobs are running, and accepts when idle', async () => {
    const runDir = makeRunDir()
    writeFileSync(
      join(runDir, 'update-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'ready',
        currentVersion: 'v1.0.9',
        targetVersion: 'v1.1.0',
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
      'utf8',
    )

    const liveAgents = [
      { id: 'a1', status: 'running', inbox: { nextTurn: [] as string[], nextStep: [] as string[] } },
    ]
    const liveJobs = [{ id: 'j1', status: 'running' }]
    const { ctx, invoke } = setupHost({ runDir, agents: liveAgents, jobs: liveJobs })

    const blocked = await invoke(REINS_UPDATE_APPLY_PATH, 'POST')
    expect(blocked.status).toBe(409)
    expect(blocked.json).toMatchObject({
      accepted: false,
      reason: 'busy',
      tasks: { busy: true, activeAgentCount: 1, queuedMessageCount: 0, activeJobCount: 1 },
    })
    expect(existsSync(join(runDir, 'update-apply.signal'))).toBe(false)

    // Mark sessions and jobs idle -> apply succeeds and writes apply signal.
    liveAgents[0]!.status = 'idle'
    liveJobs[0]!.status = 'completed'
    const accepted = await invoke(REINS_UPDATE_APPLY_PATH, 'POST')
    expect(accepted.status).toBe(202)
    expect(accepted.json).toEqual({ accepted: true, targetVersion: 'v1.1.0' })
    const signalPayload = JSON.parse(readFileSync(join(runDir, 'update-apply.signal'), 'utf8')) as { targetVersion: string }
    expect(signalPayload.targetVersion).toBe('v1.1.0')

    // Duplicate apply while installing is rejected.
    const duplicate = await invoke(REINS_UPDATE_APPLY_PATH, 'POST')
    expect(duplicate.status).toBe(409)
    expect(duplicate.json).toMatchObject({ accepted: false, reason: 'already-installing' })

    await ctx.fiber.dispose()
  })

  it('rejects apply with 409 not-ready when no update is staged', async () => {
    const runDir = makeRunDir()
    writeFileSync(
      join(runDir, 'update-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'idle',
        currentVersion: 'v1.0.9',
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
      'utf8',
    )

    const { ctx, invoke } = setupHost({ runDir, agents: [], jobs: [] })
    const res = await invoke(REINS_UPDATE_APPLY_PATH, 'POST')
    expect(res.status).toBe(409)
    expect(res.json).toMatchObject({ accepted: false, reason: 'not-ready' })
    await ctx.fiber.dispose()
  })

  it('attaches filtered pendingReleases from staged slot changelog.json and rejects traversal/corrupt/oversized/symlink files', async () => {
    const rootDir = makeRunDir()
    const runDir = join(rootDir, 'run')
    const slotDir = join(rootDir, 'releases', 'v1.4.0')
    mkdirSync(runDir, { recursive: true })
    mkdirSync(slotDir, { recursive: true })

    writeFileSync(
      join(runDir, 'update-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'ready',
        currentVersion: 'v1.2.1',
        targetVersion: 'v1.4.0',
        updatedAt: '2026-12-11T00:00:00.000Z',
      }),
      'utf8',
    )

    const sampleChangelog = {
      schemaVersion: 1,
      releases: [
        {
          version: 'v1.4.0',
          date: '2026-12-15',
          title: { zh: '桌面壳层与用量看板', en: 'Desktop shell and usage' },
          summary: { zh: '每日用量与多模态升级', en: 'Daily usage and voice' },
          highlights: [
            {
              id: 'v1.4.0-usage',
              kind: 'feature',
              title: { zh: '每日 Token 用量看板', en: 'Daily token usage' },
              description: { zh: '按天查看 Token 消耗。', en: 'Inspect daily token usage.' },
              action: { kind: 'none' },
            },
          ],
        },
        {
          version: 'v1.3.1',
          date: '2026-12-11',
          title: { zh: '更新日志', en: 'Changelog' },
          summary: { zh: '升级前后均可查看亮点', en: 'Preview changes before and after upgrade' },
          highlights: [
            {
              id: 'v1.3.1-log',
              kind: 'feature',
              title: { zh: '新版亮点', en: 'What\'s New' },
              description: { zh: '升级后自动提示一次。', en: 'Shown once after upgrading.' },
              action: { kind: 'none' },
            },
          ],
        },
        {
          version: 'v1.2.1',
          date: '2026-12-11',
          title: { zh: '旧版本', en: 'Current version' },
          summary: { zh: '已在运行中，不应包含在待升级预览', en: 'Already installed' },
          highlights: [
            {
              id: 'v1.2.1-old',
              kind: 'fix',
              title: { zh: '旧修复', en: 'Old fix' },
              description: { zh: '已在当前版本中。', en: 'Already in current version.' },
              action: { kind: 'none' },
            },
          ],
        },
      ],
    }
    writeFileSync(join(slotDir, 'changelog.json'), JSON.stringify(sampleChangelog), 'utf8')

    const { ctx, invoke } = setupHost({ runDir, agents: [], jobs: [] })
    const status = await invoke(REINS_UPDATE_STATUS_PATH, 'GET')
    expect(status.status).toBe(200)
    const pending = status.json?.pendingReleases as Array<{ version: string }> | undefined
    expect(pending?.map(r => r.version)).toEqual(['v1.4.0', 'v1.3.1'])

    // Path traversal targetVersion is refused.
    expect(readPendingReleasesFromStagedSlot(runDir, 'v1.2.1', '../etc')).toBeUndefined()

    // Corrupted JSON degrades cleanly to undefined.
    writeFileSync(join(slotDir, 'changelog.json'), '{not-json', 'utf8')
    expect(readPendingReleasesFromStagedSlot(runDir, 'v1.2.1', 'v1.4.0')).toBeUndefined()

    // Oversized file (>512 KiB) is rejected.
    writeFileSync(join(slotDir, 'changelog.json'), ' '.repeat(600 * 1024), 'utf8')
    expect(readPendingReleasesFromStagedSlot(runDir, 'v1.2.1', 'v1.4.0')).toBeUndefined()

    // Symlink pointing outside releases root is rejected.
    const externalFile = join(rootDir, 'secret.json')
    writeFileSync(externalFile, JSON.stringify(sampleChangelog), 'utf8')
    rmSync(join(slotDir, 'changelog.json'))
    symlinkSync(externalFile, join(slotDir, 'changelog.json'))
    expect(readPendingReleasesFromStagedSlot(runDir, 'v1.2.1', 'v1.4.0')).toBeUndefined()

    await ctx.fiber.dispose()
  })
})
