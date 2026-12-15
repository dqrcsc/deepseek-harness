/**
 * Background daemon supervisor managing `dsh --profile web`, single-instance locking, URL token capture, log rotation, and crash recovery.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { createProxyAwareFetch } from './proxy.ts'
import {
  DEFAULT_AUTO_UPDATE,
  DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  REINS_UPDATE_RUN_DIR_ENV,
  RotatingLogWriter,
  SUPERVISOR_LAUNCH_MARKER,
  atomicWriteText,
  compareVersions,
  detectCoreStartupFailure,
  ensureReinsDefaultBundles,
  extractWebLaunchUrl,
  isExecutedAsMain,
  isJsonRecord,
  isProcessAlive,
  probePortAvailable,
  readCurrentVersion,
  readReinsConfig,
  readReinsUpdateState,
  readUpdateApplySignal,
  resolveReinsPaths,
  resolveReleaseSlotPaths,
  writeDaemonStatus,
  writeReinsUpdateState,
  type DaemonLifecycleState,
  type ReinsPaths,
  type ReinsUpdateState,
  type ReleaseTarget,
} from './shared.ts'
import {
  isStagedReleaseSlotReady,
  stageReleaseUpdate,
  type FetchLike,
} from './upgrader.ts'

export { probePortAvailable } from './shared.ts'

const BACKOFF_DELAYS_MS = [1_500, 4_000, 10_000] as const
const HEALTHY_UPTIME_RESET_MS = 30_000
const MAX_CONSECUTIVE_CRASHES = 5
const STOP_POLL_INTERVAL_MS = 150
const CHILD_EXIT_GRACE_MS = 4_000
const DEFAULT_INITIAL_UPDATE_CHECK_DELAY_MS = 30_000

/**
 * Enrich `PATH` on macOS using the user's login shell so Agent commands find Homebrew, pyenv, nvm, and cargo.
 * @param env - Current process environment.
 * @param platform - Active OS platform.
 * @returns Merged `PATH` string preserving order without empty entries.
 */
export function resolveEnrichedPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const currentPath = env.PATH ?? env.Path ?? ''
  if (platform !== 'darwin') return currentPath
  const shell = env.SHELL?.trim() || '/bin/zsh'
  const probe = spawnSync(shell, ['-lic', 'printf "__REINS_LOGIN_PATH__=%s\\n" "$PATH"'], {
    encoding: 'utf8',
    timeout: 3_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (probe.status !== 0 || typeof probe.stdout !== 'string') return currentPath
  const marker = '__REINS_LOGIN_PATH__='
  const matchedLine = probe.stdout.split(/\r?\n/u).find(line => line.startsWith(marker))
  if (matchedLine === undefined) return currentPath
  const loginPath = matchedLine.slice(marker.length).trim()
  if (loginPath === '') return currentPath
  const seen = new Set<string>()
  const merged: string[] = []
  for (const segment of [...loginPath.split(':'), ...currentPath.split(':')]) {
    const trimmed = segment.trim()
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed)
      merged.push(trimmed)
    }
  }
  return merged.join(':')
}

/**
 * Construct the child environment for `dsh --profile web`, isolating `DSH_HOME` to `<root>/data`.
 * @param paths - Resolved Reins installation paths.
 * @param baseEnv - Parent supervisor environment.
 * @param platform - Active OS platform.
 * @returns Clean environment passed to the `dsh` child process.
 */
export function buildDaemonChildEnv(
  paths: ReinsPaths,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('DSH_')) continue
    if (key.toUpperCase().startsWith('REINS_')) continue
    childEnv[key] = value
  }
  const enrichedPath = resolveEnrichedPath(baseEnv, platform)
  if (platform === 'win32') {
    childEnv.Path = enrichedPath
  } else {
    childEnv.PATH = enrichedPath
  }
  childEnv.DSH_HOME = paths.dataDir
  childEnv.DSH_TELEMETRY_DISABLED = '1'
  childEnv[REINS_UPDATE_RUN_DIR_ENV] = paths.runDir
  return childEnv
}

function tryAcquireLock(lockFile: string, pid: number): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)
      try {
        writeSync(fd, `${JSON.stringify({ pid, acquiredAt: new Date().toISOString() })}\n`, undefined, 'utf8')
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let holderPid: number | undefined
      try {
        const raw: unknown = JSON.parse(readFileSync(lockFile, 'utf8'))
        if (isJsonRecord(raw) && typeof raw.pid === 'number') holderPid = raw.pid
      } catch (readError) {
        // Corrupt or mid-write lock file is treated as stale when unparseable.
        void readError
      }
      if (holderPid !== undefined && isProcessAlive(holderPid)) {
        return false
      }
      rmSync(lockFile, { force: true })
    }
  }
  return false
}

function terminateChildTree(child: ChildProcess, platform: NodeJS.Platform): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(escalationTimer)
      resolvePromise()
    }
    child.once('close', finish)
    const escalationTimer = setTimeout(() => {
      if (child.pid !== undefined) {
        if (platform === 'win32') {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
        } else {
          try {
            child.kill('SIGKILL')
          } catch (killError) {
            // Child already exited between timeout scheduling and SIGKILL.
            void killError
          }
        }
      }
      finish()
    }, CHILD_EXIT_GRACE_MS)

    if (platform === 'win32' && child.pid !== undefined) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } else {
      try {
        child.kill('SIGTERM')
      } catch (killError) {
        // Child exited concurrently before SIGTERM delivery.
        void killError
        finish()
      }
    }
  })
}

/** Options controlling one supervisor execution (including injectable overrides for unit tests). */
export interface SupervisorRunOptions {
  /** Explicit installation root (`~/.reins` or `%LOCALAPPDATA%\Reins`). */
  readonly rootDir?: string | undefined
  /** Explicit version slot override (defaults to reading `current`). */
  readonly version?: string | undefined
  /** Optional override for the Node executable path (used by isolated unit tests). */
  readonly nodeExecutableOverride?: string | undefined
  /** Optional override for the child script path and arguments (used by isolated unit tests). */
  readonly childArgsOverride?: readonly string[] | undefined
  /** Optional override for the child environment (used by isolated unit tests). */
  readonly childEnvOverride?: NodeJS.ProcessEnv | undefined
  /** Optional maximum log file size before rotation. */
  readonly maxLogBytes?: number | undefined
  /** Optional backoff delays in milliseconds for crash-recovery tests. */
  readonly backoffDelaysMs?: readonly number[] | undefined
  /** Optional override enabling/disabling background auto-update checks (defaults to `config.autoUpdate`). */
  readonly autoUpdateOverride?: boolean | undefined
  /** Optional delay in milliseconds before the first background update check (defaults to 30,000 ms). */
  readonly initialUpdateCheckDelayMs?: number | undefined
  /** Optional periodic background update check interval in milliseconds. */
  readonly updateCheckIntervalMs?: number | undefined
  /** Optional fetch implementation override for offline auto-updater unit tests. */
  readonly fetchImpl?: FetchLike | undefined
  /** Optional release target triple override for cross-platform auto-updater tests. */
  readonly updateTargetOverride?: ReleaseTarget | undefined
  /** Optional hook overriding detached `internal-finish-upgrade` spawning in unit tests. */
  readonly onApplyUpgradeOverride?: (
    (event: { readonly fromVersion: string; readonly toVersion: string }) => Promise<void> | void
  ) | undefined
}

interface ChildExitOutcome {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly spawnError?: Error
}

/**
 * Run the foreground supervisor loop (invoked inside a detached background process by `reins start`).
 * @param options - Root path, version slot, and optional test overrides.
 * @returns Exit status code (`0` on clean stop or duplicate-instance skip, `1` on fatal startup failure).
 */
export async function runSupervisor(options: SupervisorRunOptions = {}): Promise<number> {
  const paths = resolveReinsPaths(options.rootDir)
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    chmodSync(paths.runDir, 0o700)
  }
  mkdirSync(paths.dataDir, { recursive: true })

  if (!tryAcquireLock(paths.supervisorLockFile, process.pid)) {
    return 0
  }

  rmSync(paths.stopSignalFile, { force: true })
  rmSync(paths.updateApplySignalFile, { force: true })
  rmSync(paths.webUrlFile, { force: true })

  const logger = new RotatingLogWriter(paths.daemonLogFile, options.maxLogBytes)
  try {
    const seeded = ensureReinsDefaultBundles(paths.dataDir)
    if (seeded.added.length > 0) {
      logger.writeLine(`[${new Date().toISOString()}] seeded Reins default bundles: ${seeded.added.join(', ')}`)
    }
  } catch (error) {
    logger.writeLine(
      `[${new Date().toISOString()}] warn: failed to seed default bundles: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const startedAt = new Date().toISOString()
  const config = readReinsConfig(paths.configFile)
  const activeVersion = options.version ?? readCurrentVersion(paths.currentFile)
  if (activeVersion === undefined) {
    logger.writeLine(`[${new Date().toISOString()}] fatal: missing active version pointer at ${paths.currentFile}`)
    rmSync(paths.supervisorLockFile, { force: true })
    return 1
  }

  const slot = resolveReleaseSlotPaths(paths.releasesDir, activeVersion)
  const nodeExe = options.nodeExecutableOverride ?? slot.nodeExecutable
  const childArgs = options.childArgsOverride ?? [
    slot.dshBinScript,
    '--profile',
    'web',
    '--no-open',
    '--host',
    config.host,
    '--port',
    String(config.port),
  ]
  const baseUrl = `http://${config.host}:${String(config.port)}/`

  const updateStatus = (
    state: DaemonLifecycleState,
    extra: { readonly childPid?: number; readonly error?: string; readonly startupError?: string } = {},
  ): void => {
    writeDaemonStatus(paths.statusFile, {
      state,
      pid: process.pid,
      ...(extra.childPid !== undefined ? { childPid: extra.childPid } : {}),
      host: config.host,
      port: config.port,
      version: activeVersion,
      baseUrl,
      startedAt,
      updatedAt: new Date().toISOString(),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
      ...(extra.startupError !== undefined ? { startupError: extra.startupError } : {}),
    })
  }

  const portFree = await probePortAvailable(config.host, config.port)
  if (!portFree) {
    const message = `Port ${config.host}:${String(config.port)} is already occupied by another process. Run "reins config set port <port>" to select a different port.`
    logger.writeLine(`[${new Date().toISOString()}] ${message}`)
    updateStatus('port-conflict', { error: message })
    rmSync(paths.supervisorLockFile, { force: true })
    return 1
  }

  const control: { stopRequested: boolean } = { stopRequested: false }
  const isStopRequested = (): boolean => control.stopRequested || existsSync(paths.stopSignalFile)
  let activeChild: ChildProcess | undefined
  let sleepWake: (() => void) | undefined
  let pendingApplyTarget: string | undefined

  const writeUpdateState = (partial: Omit<ReinsUpdateState, 'schemaVersion' | 'currentVersion' | 'updatedAt'>): void => {
    writeReinsUpdateState(paths.updateStateFile, {
      schemaVersion: 1,
      currentVersion: activeVersion,
      updatedAt: new Date().toISOString(),
      ...partial,
    })
  }

  const existingUpdateState = readReinsUpdateState(paths.updateStateFile)
  const existingReadyState = existingUpdateState?.phase === 'ready'
    && existingUpdateState.targetVersion !== undefined
    && compareVersions(existingUpdateState.targetVersion, activeVersion) > 0
    && isStagedReleaseSlotReady(paths.releasesDir, existingUpdateState.targetVersion)
    ? existingUpdateState
    : undefined
  if (existingReadyState !== undefined) {
    writeUpdateState({
      phase: 'ready',
      targetVersion: existingReadyState.targetVersion,
      percent: 100,
      ...(existingReadyState.resolvedSource !== undefined ? { resolvedSource: existingReadyState.resolvedSource } : {}),
      ...(existingReadyState.checkedAt !== undefined ? { checkedAt: existingReadyState.checkedAt } : {}),
      ...(existingReadyState.downloadedAt !== undefined ? { downloadedAt: existingReadyState.downloadedAt } : {}),
    })
  } else {
    writeUpdateState({
      phase: 'idle',
      ...(existingUpdateState?.checkedAt !== undefined ? { checkedAt: existingUpdateState.checkedAt } : {}),
    })
  }

  const isStoppingOrApplying = (): boolean => control.stopRequested || pendingApplyTarget !== undefined
  let updateCheckInFlight = false
  const runAutoUpdateCheck = async (manual: boolean): Promise<void> => {
    if (updateCheckInFlight || isStoppingOrApplying()) return
    const liveConfig = readReinsConfig(paths.configFile)
    const enabled = options.autoUpdateOverride ?? liveConfig.autoUpdate ?? DEFAULT_AUTO_UPDATE
    if (!manual && !enabled) return

    updateCheckInFlight = true
    const beforeState = readReinsUpdateState(paths.updateStateFile)
    const readyBeforeState = beforeState?.phase === 'ready'
      && beforeState.targetVersion !== undefined
      && compareVersions(beforeState.targetVersion, activeVersion) > 0
      && isStagedReleaseSlotReady(paths.releasesDir, beforeState.targetVersion)
      ? beforeState
      : undefined
    const checkStartedAt = new Date().toISOString()

    try {
      if (manual || readyBeforeState === undefined) {
        writeUpdateState({
          phase: 'checking',
          ...(beforeState?.checkedAt !== undefined ? { checkedAt: beforeState.checkedAt } : {}),
        })
      }
      const loggedRoutes = new Set<string>()
      const updateFetch = options.fetchImpl ?? createProxyAwareFetch({
        configProxy: liveConfig.proxy,
        proxyOverride: process.env.REINS_PROXY,
        onRoute: (event) => {
          if (event.mode === 'proxy' || event.reason !== undefined) {
            const key = `${event.mode}:${event.proxyUrl ?? ''}:${event.reason ?? ''}`
            if (loggedRoutes.has(key)) return
            loggedRoutes.add(key)
            const targetDesc = event.mode === 'proxy'
              ? `proxy ${event.proxyUrl ?? '(auto)'}`
              : 'direct'
            const reasonPart = event.reason !== undefined ? ` (${event.reason})` : ''
            logger.writeLine(`[${new Date().toISOString()}] updater: routing ${event.url} via ${targetDesc}${reasonPart}`)
          }
        },
      })
      const staged = await stageReleaseUpdate({
        paths,
        config: liveConfig,
        fetchImpl: updateFetch,
        proxyOverride: process.env.REINS_PROXY,
        targetOverride: options.updateTargetOverride,
        onFallback: (event) => {
          logger.writeLine(
            `[${new Date().toISOString()}] updater: ${event.stage} failed on ${event.failedSource} (${event.reason}); failing over to ${event.nextSource}`,
          )
        },
        onProgress: (percent, targetVersion, sourceLabel) => {
          if (isStoppingOrApplying()) return
          writeUpdateState({
            phase: 'downloading',
            targetVersion,
            percent,
            resolvedSource: sourceLabel,
            checkedAt: checkStartedAt,
          })
        },
        onVerifying: (targetVersion, sourceLabel) => {
          if (isStoppingOrApplying()) return
          writeUpdateState({
            phase: 'verifying',
            targetVersion,
            percent: 100,
            resolvedSource: sourceLabel,
            checkedAt: checkStartedAt,
          })
        },
      })
      if (isStoppingOrApplying()) return
      if (staged.outcome === 'ready') {
        const downloadedAt = staged.alreadyStaged && beforeState?.downloadedAt !== undefined
          ? beforeState.downloadedAt
          : new Date().toISOString()
        logger.writeLine(
          `[${new Date().toISOString()}] updater: release ${staged.targetVersion} is staged and ready (${staged.resolvedSource})`,
        )
        writeUpdateState({
          phase: 'ready',
          targetVersion: staged.targetVersion,
          percent: 100,
          resolvedSource: staged.resolvedSource,
          checkedAt: checkStartedAt,
          downloadedAt,
        })
      } else {
        writeUpdateState({
          phase: 'idle',
          resolvedSource: staged.resolvedSource,
          checkedAt: checkStartedAt,
        })
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      logger.writeLine(`[${new Date().toISOString()}] updater: check/stage failed (${message})`)
      if (isStoppingOrApplying()) return
      if (readyBeforeState !== undefined) {
        writeUpdateState({
          phase: 'ready',
          targetVersion: readyBeforeState.targetVersion,
          percent: 100,
          ...(readyBeforeState.resolvedSource !== undefined ? { resolvedSource: readyBeforeState.resolvedSource } : {}),
          checkedAt: checkStartedAt,
          ...(readyBeforeState.downloadedAt !== undefined ? { downloadedAt: readyBeforeState.downloadedAt } : {}),
        })
      } else {
        writeUpdateState({
          phase: 'error',
          checkedAt: checkStartedAt,
          error: message,
        })
      }
    } finally {
      updateCheckInFlight = false
    }
  }

  const requestStop = (): void => {
    if (control.stopRequested) return
    control.stopRequested = true
    sleepWake?.()
    if (activeChild !== undefined) {
      void terminateChildTree(activeChild, process.platform)
    }
  }

  const onSigTerm = (): void => { requestStop() }
  const onSigInt = (): void => { requestStop() }
  process.on('SIGTERM', onSigTerm)
  process.on('SIGINT', onSigInt)

  const autoUpdateEnabled = options.autoUpdateOverride ?? config.autoUpdate ?? DEFAULT_AUTO_UPDATE
  const initialDelayMs = options.initialUpdateCheckDelayMs ?? DEFAULT_INITIAL_UPDATE_CHECK_DELAY_MS
  const intervalMs = options.updateCheckIntervalMs
    ?? ((config.updateCheckIntervalMinutes ?? DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES) * 60_000)

  let initialUpdateTimer: ReturnType<typeof setTimeout> | undefined
  let periodicUpdateTimer: ReturnType<typeof setInterval> | undefined
  if (autoUpdateEnabled) {
    initialUpdateTimer = setTimeout(() => {
      void runAutoUpdateCheck(false)
    }, initialDelayMs)
    initialUpdateTimer.unref()
    periodicUpdateTimer = setInterval(() => {
      void runAutoUpdateCheck(false)
    }, intervalMs)
    periodicUpdateTimer.unref()
  }

  const stopPoller = setInterval(() => {
    if (existsSync(paths.stopSignalFile)) {
      requestStop()
      return
    }
    if (existsSync(paths.updateCheckSignalFile)) {
      rmSync(paths.updateCheckSignalFile, { force: true })
      void runAutoUpdateCheck(true)
    }
    if (existsSync(paths.updateApplySignalFile) && !control.stopRequested && pendingApplyTarget === undefined) {
      const applyReq = readUpdateApplySignal(paths.updateApplySignalFile)
      rmSync(paths.updateApplySignalFile, { force: true })
      if (applyReq === undefined) {
        logger.writeLine(`[${new Date().toISOString()}] updater: ignored malformed apply signal`)
        return
      }
      if (applyReq.targetVersion === activeVersion) {
        writeUpdateState({ phase: 'idle', checkedAt: new Date().toISOString() })
        return
      }
      if (!isStagedReleaseSlotReady(paths.releasesDir, applyReq.targetVersion)) {
        const errMsg = `Staged release ${applyReq.targetVersion} is missing or incomplete; please check for updates again.`
        logger.writeLine(`[${new Date().toISOString()}] updater: ${errMsg}`)
        writeUpdateState({ phase: 'error', targetVersion: applyReq.targetVersion, error: errMsg })
        return
      }
      logger.writeLine(
        `[${new Date().toISOString()}] updater: applying staged release ${activeVersion} -> ${applyReq.targetVersion}`,
      )
      pendingApplyTarget = applyReq.targetVersion
      writeUpdateState({
        phase: 'installing',
        targetVersion: applyReq.targetVersion,
        percent: 100,
      })
      requestStop()
    }
  }, STOP_POLL_INTERVAL_MS)
  stopPoller.unref()

  const backoffSchedule = options.backoffDelaysMs ?? BACKOFF_DELAYS_MS
  let consecutiveCrashes = 0
  let exitCode = 0

  try {
    updateStatus('starting')
    const childEnv = options.childEnvOverride ?? buildDaemonChildEnv(paths)
    const workingDir = existsSync(homedir()) ? homedir() : paths.rootDir

    while (!control.stopRequested) {
      const childStartedMs = Date.now()
      logger.writeLine(`[${new Date().toISOString()}] ${SUPERVISOR_LAUNCH_MARKER}${activeVersion}) on ${baseUrl}`)

      const child = spawn(nodeExe, [...childArgs], {
        cwd: workingDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      activeChild = child

      const launchLines: string[] = []
      let launchStartupError: string | undefined
      let launchUrlAnnounced = false
      let readySettleTimer: ReturnType<typeof setTimeout> | undefined

      const publishRunningStatus = (launchUrl: string): void => {
        if (activeChild !== child || isStopRequested()) return
        launchUrlAnnounced = true
        atomicWriteText(paths.webUrlFile, `${launchUrl}\n`, 0o600)
        updateStatus('running', {
          ...(child.pid !== undefined ? { childPid: child.pid } : {}),
          ...(launchStartupError !== undefined ? { startupError: launchStartupError } : {}),
        })
      }

      const observeLine = (line: string, inspectUrl: boolean): void => {
        logger.writeLine(line)
        if (launchLines.length < 400) {
          launchLines.push(line)
        }
        const detected = detectCoreStartupFailure(launchLines)
        if (detected !== undefined && detected !== launchStartupError) {
          launchStartupError = detected
          if (launchUrlAnnounced && activeChild === child && !isStopRequested()) {
            updateStatus('running', {
              ...(child.pid !== undefined ? { childPid: child.pid } : {}),
              startupError: launchStartupError,
            })
          }
        }
        if (inspectUrl) {
          const launchUrl = extractWebLaunchUrl(line)
          if (launchUrl !== undefined) {
            if (readySettleTimer !== undefined) clearTimeout(readySettleTimer)
            // Brief settle allows preceding stderr activation warnings to flush before marking the launch healthy.
            readySettleTimer = setTimeout(() => {
              readySettleTimer = undefined
              publishRunningStatus(launchUrl)
            }, 60)
            readySettleTimer.unref()
          }
        }
      }

      const attachLineLogger = (stream: NodeJS.ReadableStream | null, inspectUrl: boolean): void => {
        if (stream === null) return
        let remainder = ''
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string) => {
          const combined = remainder + chunk
          const lines = combined.split(/\r?\n/u)
          remainder = lines.pop() ?? ''
          for (const line of lines) {
            observeLine(line, inspectUrl)
          }
        })
        stream.once('end', () => {
          if (remainder !== '') {
            observeLine(remainder, inspectUrl)
          }
        })
      }

      attachLineLogger(child.stdout, true)
      attachLineLogger(child.stderr, false)

      const outcome = await new Promise<ChildExitOutcome>((resolvePromise) => {
        child.once('error', (err) => {
          resolvePromise({ code: 1, signal: null, spawnError: err })
        })
        child.once('close', (code, signal) => {
          resolvePromise({ code, signal })
        })
      })
      if (readySettleTimer !== undefined) {
        clearTimeout(readySettleTimer)
        readySettleTimer = undefined
      }
      activeChild = undefined
      rmSync(paths.webUrlFile, { force: true })

      if (isStopRequested()) {
        control.stopRequested = true
        break
      }

      if (outcome.spawnError !== undefined) {
        const errMsg = `Failed to execute Node host (${nodeExe}): ${outcome.spawnError.message}`
        logger.writeLine(`[${new Date().toISOString()}] supervisor error: ${errMsg}`)
        updateStatus('failed', { error: errMsg })
        exitCode = 1
        break
      }

      const ranMs = Date.now() - childStartedMs
      if (ranMs >= HEALTHY_UPTIME_RESET_MS) {
        consecutiveCrashes = 0
      } else {
        consecutiveCrashes += 1
      }

      logger.writeLine(
        `[${new Date().toISOString()}] supervisor: child exited unexpectedly (code=${String(outcome.code)}, signal=${String(outcome.signal)}, consecutive=${String(consecutiveCrashes)})`,
      )

      if (consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
        const fatalMsg = `Web host crashed ${String(consecutiveCrashes)} times consecutively; check ${paths.daemonLogFile}`
        logger.writeLine(`[${new Date().toISOString()}] supervisor fatal: ${fatalMsg}`)
        updateStatus('failed', { error: fatalMsg })
        exitCode = 1
        break
      }

      updateStatus('starting')
      const delayMs = backoffSchedule[Math.min(consecutiveCrashes - 1, backoffSchedule.length - 1)] ?? 2_000
      await new Promise<void>((resolveSleep) => {
        const timer = setTimeout(() => {
          sleepWake = undefined
          resolveSleep()
        }, delayMs)
        sleepWake = () => {
          clearTimeout(timer)
          sleepWake = undefined
          resolveSleep()
        }
      })
    }

    if (exitCode === 0) {
      logger.writeLine(`[${new Date().toISOString()}] supervisor: stopped cleanly`)
      updateStatus('stopped')
    }
  } finally {
    if (initialUpdateTimer !== undefined) clearTimeout(initialUpdateTimer)
    if (periodicUpdateTimer !== undefined) clearInterval(periodicUpdateTimer)
    clearInterval(stopPoller)
    process.off('SIGTERM', onSigTerm)
    process.off('SIGINT', onSigInt)
    rmSync(paths.webUrlFile, { force: true })
    rmSync(paths.stopSignalFile, { force: true })
    rmSync(paths.supervisorLockFile, { force: true })
  }

  if (pendingApplyTarget !== undefined) {
    if (options.onApplyUpgradeOverride !== undefined) {
      await options.onApplyUpgradeOverride({ fromVersion: activeVersion, toVersion: pendingApplyTarget })
    } else {
      const targetSlot = resolveReleaseSlotPaths(paths.releasesDir, pendingApplyTarget)
      const handoff = spawn(
        targetSlot.nodeExecutable,
        [
          targetSlot.cliScript,
          '--root',
          paths.rootDir,
          'internal-finish-upgrade',
          '--from',
          activeVersion,
          '--to',
          pendingApplyTarget,
        ],
        {
          cwd: existsSync(homedir()) ? homedir() : paths.rootDir,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        },
      )
      handoff.on('error', (spawnErr) => {
        logger.writeLine(
          `[${new Date().toISOString()}] updater: failed to launch upgrade handoff (${spawnErr.message})`,
        )
        writeUpdateState({
          phase: 'error',
          targetVersion: pendingApplyTarget,
          error: `Failed to launch upgrade handoff: ${spawnErr.message}`,
        })
      })
      handoff.unref()
    }
  }
  return exitCode
}

if (isExecutedAsMain(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      root: { type: 'string' },
      version: { type: 'string' },
    },
    strict: false,
  })
  const rootOpt = typeof values.root === 'string' ? values.root : undefined
  const versionOpt = typeof values.version === 'string' ? values.version : undefined
  void runSupervisor({ rootDir: rootOpt, version: versionOpt }).then((code) => {
    process.exitCode = code
  })
}
