/**
 * Host routes exposing Reins background updater status, manual update checks,
 * and task-gated atomic restart requests to the Web client.
 *
 * Activated only when the Reins daemon supervisor injects `REINS_UPDATE_RUN_DIR`
 * into the `dsh --profile web` process; source-mode `dsh web` and Desktop hosts
 * register nothing.
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-jobs'
import {
  filterReleasesBetween,
  isValidReinsVersion,
  parseReinsChangelog,
  type ReinsChangelogRelease,
} from './changelog.ts'
import type {
  ReinsUpdateApplyResponse,
  ReinsUpdatePhase,
  ReinsUpdateStatusResponse,
  ReinsUpdateTasksSnapshot,
} from './types.ts'

/** Environment variable injected by the Reins supervisor pointing to `<root>/run`. */
export const REINS_UPDATE_RUN_DIR_ENV = 'REINS_UPDATE_RUN_DIR'

/** Authenticated GET route returning updater state and live Host task counts. */
export const REINS_UPDATE_STATUS_PATH = '/api/reins/update/status'

/** Authenticated POST route triggering an immediate background update check. */
export const REINS_UPDATE_CHECK_PATH = '/api/reins/update/check'

/** Authenticated POST route requesting task-gated activation and daemon restart. */
export const REINS_UPDATE_APPLY_PATH = '/api/reins/update/apply'

const VALID_PHASES: ReadonlySet<string> = new Set<ReinsUpdatePhase>([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'ready',
  'installing',
  'error',
])

interface PersistedUpdateState {
  readonly phase: ReinsUpdatePhase
  readonly currentVersion: string
  readonly targetVersion?: string
  readonly percent?: number
  readonly resolvedSource?: string
  readonly checkedAt?: string
  readonly downloadedAt?: string
  readonly updatedAt: string
  readonly error?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function atomicWritePrivateText(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tempPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') chmodSync(tempPath, 0o600)
    renameSync(tempPath, filePath)
  } finally {
    rmSync(tempPath, { force: true })
  }
}

function readPersistedUpdateState(stateFile: string): PersistedUpdateState | undefined {
  if (!existsSync(stateFile)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch (error) {
    // Concurrent atomic replacement or truncated crash output falls back to absent state.
    void error
    return undefined
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1) return undefined
  const {
    phase,
    currentVersion,
    targetVersion,
    percent,
    resolvedSource,
    checkedAt,
    downloadedAt,
    updatedAt,
    error,
  } = parsed
  if (
    typeof phase !== 'string'
    || !VALID_PHASES.has(phase)
    || typeof currentVersion !== 'string'
    || typeof updatedAt !== 'string'
  ) {
    return undefined
  }
  return {
    phase: phase as ReinsUpdatePhase,
    currentVersion,
    ...(typeof targetVersion === 'string' && targetVersion !== '' ? { targetVersion } : {}),
    ...(typeof percent === 'number' && Number.isFinite(percent) ? { percent } : {}),
    ...(typeof resolvedSource === 'string' && resolvedSource !== '' ? { resolvedSource } : {}),
    ...(typeof checkedAt === 'string' && checkedAt !== '' ? { checkedAt } : {}),
    ...(typeof downloadedAt === 'string' && downloadedAt !== '' ? { downloadedAt } : {}),
    updatedAt,
    ...(typeof error === 'string' && error !== '' ? { error } : {}),
  }
}

/**
 * Inspect whether stopping the Host right now would interrupt active sessions,
 * queued user messages, or running background jobs.
 * @param ctx - Host plugin context carrying optional `agents` and `jobs` services.
 * @returns Structured workload snapshot.
 */
export function inspectReinsActiveTasks(ctx: Context): ReinsUpdateTasksSnapshot {
  const agents = ctx.get('agents')
  const jobs = ctx.get('jobs')
  const liveAgents = agents?.list() ?? []
  const activeAgentCount = liveAgents.filter(agent => agent.status === 'running').length
  const queuedMessageCount = liveAgents.reduce(
    (sum, agent) => sum + agent.inbox.nextTurn.length + agent.inbox.nextStep.length,
    0,
  )
  const activeJobIds = new Set<string>()
  if (jobs !== undefined) {
    for (const owner of [undefined, ...liveAgents]) {
      for (const job of jobs.list(owner?.id)) {
        if (job.status === 'running' || job.status === 'stopping') {
          activeJobIds.add(job.id)
        }
      }
    }
  }
  const activeJobCount = activeJobIds.size
  return {
    busy: activeAgentCount > 0 || queuedMessageCount > 0 || activeJobCount > 0,
    activeAgentCount,
    queuedMessageCount,
    activeJobCount,
  }
}

const MAX_STAGED_CHANGELOG_BYTES = 512 * 1024

/**
 * Safely read and filter `(currentVersion, targetVersion]` release highlights from
 * `<root>/releases/<targetVersion>/changelog.json` while refusing path traversal,
 * symlinks, oversized files, or invalid JSON.
 * @param runDir - Reins supervisor run directory (`<root>/run`).
 * @param currentVersion - Currently running Reins version.
 * @param targetVersion - Staged target version awaiting activation.
 * @returns Filtered releases newest-first, or `undefined` when absent/invalid.
 */
export function readPendingReleasesFromStagedSlot(
  runDir: string,
  currentVersion: string,
  targetVersion: string,
): readonly ReinsChangelogRelease[] | undefined {
  if (!isValidReinsVersion(targetVersion)) return undefined
  const releasesRoot = resolve(dirname(resolve(runDir)), 'releases')
  let realReleasesRoot: string
  try {
    realReleasesRoot = realpathSync(releasesRoot)
  } catch (error) {
    // Missing or unreadable releases directory simply omits pre-update preview.
    void error
    return undefined
  }

  const candidate = resolve(realReleasesRoot, targetVersion, 'changelog.json')
  if (!candidate.startsWith(`${realReleasesRoot}${sep}`)) return undefined

  let statResult: ReturnType<typeof lstatSync>
  try {
    statResult = lstatSync(candidate)
  } catch (error) {
    // Older staged slots without changelog.json degrade cleanly to baseline update UI.
    void error
    return undefined
  }
  if (!statResult.isFile() || statResult.isSymbolicLink() || statResult.size > MAX_STAGED_CHANGELOG_BYTES) {
    return undefined
  }

  let realCandidate: string
  try {
    realCandidate = realpathSync(candidate)
  } catch (error) {
    // Unresolvable candidate fails closed without exposing filesystem details.
    void error
    return undefined
  }
  if (!realCandidate.startsWith(`${realReleasesRoot}${sep}`)) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(realCandidate, 'utf8'))
  } catch (error) {
    // Corrupted JSON never breaks update status polling.
    void error
    return undefined
  }
  const doc = parseReinsChangelog(parsed)
  if (doc === undefined) return undefined
  const filtered = filterReleasesBetween(doc.releases, currentVersion, targetVersion)
  return filtered.length > 0 ? filtered : undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res: ServerResponse, allow: 'GET' | 'POST'): void {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/**
 * Mount the Reins self-update HTTP routes on `ctx.webServer` when running inside
 * a Reins supervisor (`REINS_UPDATE_RUN_DIR` set or explicit `runDirOverride`).
 * @param ctx - Host root context.
 * @param runDirOverride - Optional run directory override for unit tests.
 */
export function registerReinsUpdateHostRoutes(ctx: Context, runDirOverride?: string): void {
  const resolvedRunDir = (runDirOverride ?? process.env[REINS_UPDATE_RUN_DIR_ENV])?.trim()
  if (resolvedRunDir === undefined || resolvedRunDir === '') return

  const stateFile = join(resolvedRunDir, 'update-state.json')
  const checkSignalFile = join(resolvedRunDir, 'update-check.signal')
  const applySignalFile = join(resolvedRunDir, 'update-apply.signal')

  ctx.inject(['webServer'], (webCtx) => {
    let applyRequested = false

    const handleStatus = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      const persisted = readPersistedUpdateState(stateFile)
      const tasks = inspectReinsActiveTasks(webCtx)
      const pendingReleases = persisted?.phase === 'ready' && persisted.targetVersion !== undefined
        ? readPendingReleasesFromStagedSlot(resolvedRunDir, persisted.currentVersion, persisted.targetVersion)
        : undefined
      const payload: ReinsUpdateStatusResponse = persisted !== undefined
        ? {
          ...persisted,
          tasks,
          ...(pendingReleases === undefined ? {} : { pendingReleases }),
        }
        : {
          phase: 'idle',
          currentVersion: process.env.DSH_CLIENT_VERSION ?? 'unknown',
          updatedAt: new Date().toISOString(),
          tasks,
        }
      sendJson(res, 200, payload)
    }

    const handleCheck = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      atomicWritePrivateText(checkSignalFile, `${new Date().toISOString()}\n`)
      sendJson(res, 202, { accepted: true })
    }

    const handleApply = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      const persisted = readPersistedUpdateState(stateFile)
      if (applyRequested || persisted?.phase === 'installing') {
        const body: ReinsUpdateApplyResponse = {
          accepted: false,
          reason: 'already-installing',
          error: 'An update installation is already in progress.',
        }
        sendJson(res, 409, body)
        return
      }
      if (persisted?.phase !== 'ready' || persisted.targetVersion === undefined) {
        const body: ReinsUpdateApplyResponse = {
          accepted: false,
          reason: 'not-ready',
          error: 'No verified update package is ready to install.',
        }
        sendJson(res, 409, body)
        return
      }
      const tasks = inspectReinsActiveTasks(webCtx)
      if (tasks.busy) {
        const body: ReinsUpdateApplyResponse = {
          accepted: false,
          reason: 'busy',
          tasks,
        }
        sendJson(res, 409, body)
        return
      }
      applyRequested = true
      atomicWritePrivateText(
        applySignalFile,
        `${JSON.stringify({ targetVersion: persisted.targetVersion, requestedAt: new Date().toISOString() }, null, 2)}\n`,
      )
      const body: ReinsUpdateApplyResponse = {
        accepted: true,
        targetVersion: persisted.targetVersion,
      }
      sendJson(res, 202, body)
    }

    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: REINS_UPDATE_STATUS_PATH, handler: handleStatus }),
      'ui-settings-general: reins update status route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: REINS_UPDATE_CHECK_PATH, handler: handleCheck }),
      'ui-settings-general: reins update check route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: REINS_UPDATE_APPLY_PATH, handler: handleApply }),
      'ui-settings-general: reins update apply route',
    )
  })
}
