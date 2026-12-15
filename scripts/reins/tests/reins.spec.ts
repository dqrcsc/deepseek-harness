/**
 * Unit and integration tests for the Reins distribution runtime, shims, supervisor, dual-slot upgrader, CLI, and POSIX installer.
 */

import { spawn } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { c as createTar } from 'tar'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REINS_CHANGELOG_SOURCE_REL,
  assertCleanSmokeDaemonLog,
  injectInstallerDefaultFallback,
  stageReleaseChangelog,
  verifyStagedClosureImports,
} from '../../build-reins-release.ts'
import { runReinsCli } from '../cli.ts'
import {
  createProxyAwareFetch,
  describeEffectiveProxy,
  fetchViaHttpProxy,
  parseMacScutilProxyOutput,
  parseWindowsRegistryProxyOutput,
  redactProxyUrl,
  resolveProxyForUrl,
  shouldBypassProxy,
} from '../proxy.ts'
import {
  FALLBACK_MIRROR_DISABLED,
  PROXY_DISABLED,
  REINS_DEFAULT_OPTIONAL_BUNDLES,
  REINS_UPDATE_RUN_DIR_ENV,
  RotatingLogWriter,
  SUPERVISOR_LAUNCH_MARKER,
  compareVersions,
  detectCoreStartupFailure,
  ensureReinsDefaultBundles,
  extractWebLaunchUrl,
  isExecutedAsMain,
  normalizeVersionTag,
  readCurrentVersion,
  readDaemonStatus,
  readReinsConfig,
  readReinsUpdateState,
  resolveBrandIdentity,
  resolveReinsPaths,
  resolveReleaseSlotPaths,
  sha256File,
  writeCurrentVersion,
  writeReinsConfig,
  writeReinsUpdateState,
  writeUpdateApplySignal,
  type LatestReleaseManifest,
  type ReleaseManifest,
  type ReleaseTarget,
} from '../shared.ts'
import {
  detectExternalCommandConflict,
  removePosixShellPath,
  renderPosixShim,
  renderWindowsCmdShim,
  renderWindowsHiddenOpenVbs,
  syncCommandShims,
  upsertPosixShellPath,
} from '../shims.ts'
import { buildDaemonChildEnv, runSupervisor } from '../supervisor.ts'
import {
  buildFallbackReleaseAssetUrl,
  buildReleaseAssetUrl,
  fetchReleaseManifest,
  fetchReleaseManifestWithSource,
  findReadyStagedUpgradeVersion,
  performRollback,
  performUpgrade,
  replaceDirectoryWithRetrySync,
  resolveEffectiveFallbackMirror,
  stageReleaseUpdate,
  type DaemonTransactionHooks,
  type FallbackAttemptEvent,
  type FetchLike,
} from '../upgrader.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const cleanupTasks: Array<() => Promise<void> | void> = []

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupTasks.push(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })
  return dir
}

async function allocateTestPort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createNetServer()
    server.once('error', rejectPromise)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        rejectPromise(new Error('Expected TCP port address'))
        return
      }
      const chosen = address.port
      server.close((err) => {
        if (err !== undefined) rejectPromise(err)
        else resolvePromise(chosen)
      })
    })
  })
}

function seedSyntheticSlot(
  releasesDir: string,
  version: string,
  target: ReleaseTarget = 'darwin-arm64',
  platform: NodeJS.Platform = process.platform,
  fallbackMirror?: string,
): string {
  const slot = resolveReleaseSlotPaths(releasesDir, version, platform)
  mkdirSync(dirname(slot.nodeExecutable), { recursive: true })
  mkdirSync(dirname(slot.dshBinScript), { recursive: true })
  mkdirSync(dirname(slot.cliScript), { recursive: true })

  if (platform === 'win32') {
    writeFileSync(slot.nodeExecutable, 'stub-node-exe', 'utf8')
  } else {
    writeFileSync(
      slot.nodeExecutable,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    )
    chmodSync(slot.nodeExecutable, 0o755)
  }

  writeFileSync(slot.dshBinScript, 'console.log("stub dsh")\n', 'utf8')
  writeFileSync(
    slot.cliScript,
    'process.stdout.write("postinstall-stub-ok\\n")\n',
    'utf8',
  )
  writeFileSync(slot.supervisorScript, 'console.log("stub supervisor")\n', 'utf8')

  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    editionVersion: version,
    dshCoreVersion: '0.2.2-rc.2',
    commit: 'abcdef123456',
    nodeVersion: '24.21.0',
    target,
    builtAt: '2026-11-16T00:00:00.000Z',
    repo: 'dqrcsc/deepseek-harness',
    ...(fallbackMirror !== undefined ? { fallbackMirror } : {}),
  }
  writeFileSync(slot.releaseManifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return slot.slotDir
}

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop()
    if (task !== undefined) await task()
  }
})

describe('Reins shared metadata, SemVer, brand personas, and log rotation', () => {
  it('normalizes and orders release tags including prereleases', () => {
    expect(normalizeVersionTag('1.0.0')).toBe('v1.0.0')
    expect(normalizeVersionTag('v1.2.3')).toBe('v1.2.3')
    expect(normalizeVersionTag('reins-v2.0.0-rc.1')).toBe('v2.0.0-rc.1')
    expect(() => normalizeVersionTag('invalid-tag')).toThrow(/Invalid edition version/u)

    expect(compareVersions('v1.0.0', 'v1.0.0')).toBe(0)
    expect(compareVersions('v1.1.0', 'v1.0.9')).toBe(1)
    expect(compareVersions('v1.0.0-rc.1', 'v1.0.0')).toBe(-1)
    expect(compareVersions('v1.0.0-rc.2', 'v1.0.0-rc.10')).toBe(-1)
  })

  it('resolves brand identities from invoked command paths and extensions', () => {
    expect(resolveBrandIdentity(undefined).displayName).toBe('执辔 Reins')
    expect(resolveBrandIdentity('/Users/demo/.reins/bin/reins').command).toBe('reins')
    expect(resolveBrandIdentity('C:\\Users\\demo\\AppData\\Local\\Reins\\bin\\loom.cmd').displayName).toBe('灵枢 Loom')
    expect(resolveBrandIdentity('/Users/demo/.reins/bin/lumen').displayName).toBe('澄明 Lumen')
    expect(resolveBrandIdentity('custom-wrapper.sh').command).toBe('reins')

    if (process.platform !== 'win32') {
      const parent = createTempDir('reins-symlink-main-')
      const realDir = join(parent, 'real')
      const linkDir = join(parent, 'alias')
      mkdirSync(realDir, { recursive: true })
      const realEntry = join(realDir, 'entry.mjs')
      writeFileSync(realEntry, 'export {}\n', 'utf8')
      symlinkSync(realDir, linkDir)
      expect(isExecutedAsMain(pathToFileURL(realEntry).href, join(linkDir, 'entry.mjs'))).toBe(true)
      expect(isExecutedAsMain(pathToFileURL(realEntry).href, join(linkDir, 'other.mjs'))).toBe(false)
    }
  })

  it('resolves isolated platform roots without touching ~/.dsh', () => {
    const macPaths = resolveReinsPaths(undefined, {}, 'darwin')
    expect(macPaths.rootDir.endsWith('.reins')).toBe(true)
    expect(macPaths.dataDir).toBe(join(macPaths.rootDir, 'data'))

    const winPaths = resolveReinsPaths(undefined, { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' }, 'win32')
    expect(winPaths.rootDir).toContain('Reins')

    const customRoot = createTempDir('reins-paths-')
    const overridden = resolveReinsPaths(undefined, { REINS_HOME: customRoot }, 'darwin')
    expect(overridden.rootDir).toBe(resolve(customRoot))
  })

  it('extracts authenticated launch URLs and rotates daemon logs at maxBytes', () => {
    expect(extractWebLaunchUrl('  dsh web: http://127.0.0.1:3180/?token=secret_123  ')).toBe(
      'http://127.0.0.1:3180/?token=secret_123',
    )
    expect(extractWebLaunchUrl('unrelated console output')).toBeUndefined()

    const dir = createTempDir('reins-log-')
    const logFile = join(dir, 'daemon.log')
    const writer = new RotatingLogWriter(logFile, 48)
    writer.writeLine('first-line-0123456789')
    writer.writeLine('second-line-0123456789')
    writer.writeLine('third-line-after-roll')

    expect(existsSync(`${logFile}.1`)).toBe(true)
    expect(readFileSync(logFile, 'utf8')).toContain('third-line-after-roll')
    expect(readFileSync(`${logFile}.1`, 'utf8')).toContain('first-line-0123456789')
  })
})

describe('Reins command shims, external PATH conflict detection, and shell PATH blocks', () => {
  it('generates shims and skips aliases colliding with external executables on PATH', () => {
    const rootDir = createTempDir('reins-shims-')
    const externalBin = createTempDir('external-bin-')
    const paths = resolveReinsPaths(rootDir, {}, process.platform)
    const config = readReinsConfig(paths.configFile)

    if (process.platform === 'win32') {
      writeFileSync(join(externalBin, 'loom.exe'), 'external', 'utf8')
    } else {
      const externalLoom = join(externalBin, 'loom')
      writeFileSync(externalLoom, '#!/bin/sh\necho external\n', { encoding: 'utf8', mode: 0o755 })
      chmodSync(externalLoom, 0o755)
    }

    const simulatedEnv: NodeJS.ProcessEnv = {
      PATH: [paths.binDir, externalBin].join(process.platform === 'win32' ? ';' : delimiter),
      PATHEXT: '.EXE;.CMD',
    }
    expect(detectExternalCommandConflict('loom', paths.binDir, simulatedEnv, process.platform)).toBeDefined()
    expect(detectExternalCommandConflict('lumen', paths.binDir, simulatedEnv, process.platform)).toBeUndefined()

    const syncResult = syncCommandShims(paths, config, { env: simulatedEnv, platform: process.platform })
    expect(syncResult.installed).toEqual(['reins', 'lumen'])
    expect(syncResult.skippedConflicts).toHaveLength(1)
    expect(syncResult.skippedConflicts[0]?.alias).toBe('loom')

    expect(renderPosixShim('reins')).toContain('--invoked-as "reins"')
    expect(renderWindowsCmdShim('loom')).toContain('--invoked-as "loom"')
    expect(renderWindowsHiddenOpenVbs()).toContain('shell.Run cmd, 0, False')
  })

  it('upserts and cleanly removes POSIX shell profile PATH blocks idempotently', () => {
    const fakeHome = createTempDir('reins-fake-home-')
    const zshrc = join(fakeHome, '.zshrc')
    writeFileSync(zshrc, 'export EDITOR=vim\n', 'utf8')

    upsertPosixShellPath('/Users/demo/.reins/bin', fakeHome)
    const afterFirst = readFileSync(zshrc, 'utf8')
    upsertPosixShellPath('/Users/demo/.reins/bin', fakeHome)
    const afterSecond = readFileSync(zshrc, 'utf8')

    expect(afterSecond).toBe(afterFirst)
    expect(afterSecond).toContain('/Users/demo/.reins/bin')
    expect(afterSecond).toContain('export EDITOR=vim')

    removePosixShellPath(fakeHome)
    const afterRemove = readFileSync(zshrc, 'utf8')
    expect(afterRemove).toBe('export EDITOR=vim\n')
  })
})

describe('Reins background supervisor isolation, crash recovery, and port-conflict guard', () => {
  it('strips ambient DSH_* and REINS_* variables while isolating DSH_HOME to <root>/data', () => {
    const rootDir = createTempDir('reins-env-')
    const paths = resolveReinsPaths(rootDir, {}, 'linux')
    const childEnv = buildDaemonChildEnv(
      paths,
      {
        PATH: '/usr/local/bin:/usr/bin',
        DSH_HOME: '/Users/dev/.dsh-custom',
        DSH_PROFILE: 'headless',
        REINS_HOME: rootDir,
        HOME: '/Users/dev',
      },
      'linux',
    )
    expect(childEnv.DSH_HOME).toBe(paths.dataDir)
    expect(childEnv.DSH_PROFILE).toBeUndefined()
    expect(childEnv.REINS_HOME).toBeUndefined()
    expect(childEnv.DSH_TELEMETRY_DISABLED).toBe('1')
    expect(childEnv[REINS_UPDATE_RUN_DIR_ENV]).toBe(paths.runDir)
    expect(childEnv.HOME).toBe('/Users/dev')
  })

  it('reports port-conflict immediately when the configured loopback port is already bound', async () => {
    const blocker: NetServer = createNetServer()
    const occupiedPort = await new Promise<number>((resolvePort, rejectPort) => {
      blocker.once('error', rejectPort)
      blocker.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const addr = blocker.address()
        if (addr === null || typeof addr === 'string') {
          rejectPort(new Error('Expected TCP address'))
          return
        }
        resolvePort(addr.port)
      })
    })
    cleanupTasks.push(
      () =>
        new Promise<void>((resolveClose) => {
          blocker.close(() => {
            resolveClose()
          })
        }),
    )

    const rootDir = createTempDir('reins-port-busy-')
    const paths = resolveReinsPaths(rootDir)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0')
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    writeReinsConfig(paths.configFile, {
      port: occupiedPort,
      host: '127.0.0.1',
      enabledAliases: ['loom', 'lumen'],
      repo: 'dqrcsc/deepseek-harness',
    })

    const code = await runSupervisor({
      rootDir,
      nodeExecutableOverride: process.execPath,
      childArgsOverride: ['-e', 'setTimeout(() => {}, 10000)'],
      childEnvOverride: buildDaemonChildEnv(paths, { PATH: process.env.PATH ?? '' }, 'linux'),
    })
    expect(code).toBe(1)
    const status = readDaemonStatus(paths.statusFile)
    expect(status?.state).toBe('port-conflict')
    expect(status?.error).toContain('reins config set port')
  })

  it('captures launch URL tokens, recovers from a child crash, enforces single-instance lock, and stops cleanly', async () => {
    const rootDir = createTempDir('reins-sup-live-')
    const paths = resolveReinsPaths(rootDir)
    const port = await allocateTestPort()
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0')
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    writeReinsConfig(paths.configFile, {
      port,
      host: '127.0.0.1',
      enabledAliases: ['loom', 'lumen'],
      repo: 'dqrcsc/deepseek-harness',
    })

    const attemptCounterFile = join(rootDir, 'child-attempts.txt')
    const mockChildScript = join(rootDir, 'mock-web-child.mjs')
    writeFileSync(
      mockChildScript,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs"',
        `const counterFile = ${JSON.stringify(attemptCounterFile)}`,
        'const prev = existsSync(counterFile) ? Number.parseInt(readFileSync(counterFile, "utf8"), 10) : 0',
        'const attempt = prev + 1',
        'writeFileSync(counterFile, String(attempt), "utf8")',
        'if (process.env.DSH_HOME === undefined) process.exit(2)',
        'if (attempt === 1) {',
        `  console.log("  dsh web: http://127.0.0.1:${String(port)}/?token=first_attempt")`,
        '  setTimeout(() => process.exit(1), 60)',
        '} else {',
        `  console.log("  dsh web: http://127.0.0.1:${String(port)}/?token=recovered_attempt_" + String(attempt))`,
        '  const timer = setInterval(() => {}, 1000)',
        '  process.on("SIGTERM", () => { clearInterval(timer); process.exit(0) })',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    const supervisorPromise = runSupervisor({
      rootDir,
      nodeExecutableOverride: process.execPath,
      childArgsOverride: [mockChildScript],
      childEnvOverride: buildDaemonChildEnv(paths, { PATH: process.env.PATH ?? '' }, 'linux'),
      backoffDelaysMs: [80],
    })
    cleanupTasks.push(async () => {
      mkdirSync(paths.runDir, { recursive: true })
      writeFileSync(paths.stopSignalFile, 'stop\n', 'utf8')
      await supervisorPromise
    })

    await expect.poll(
      () => {
        if (!existsSync(paths.webUrlFile)) return ''
        return readFileSync(paths.webUrlFile, 'utf8').trim()
      },
      { timeout: 8_000 },
    ).toBe(`http://127.0.0.1:${String(port)}/?token=recovered_attempt_2`)

    const duplicateExit = await runSupervisor({
      rootDir,
      nodeExecutableOverride: process.execPath,
      childArgsOverride: [mockChildScript],
    })
    expect(duplicateExit).toBe(0)

    writeFileSync(paths.stopSignalFile, 'stop\n', 'utf8')
    const exitCode = await supervisorPromise
    expect(exitCode).toBe(0)
    expect(existsSync(paths.webUrlFile)).toBe(false)
    expect(existsSync(paths.supervisorLockFile)).toBe(false)
    expect(readDaemonStatus(paths.statusFile)?.state).toBe('stopped')
  })
})

describe('Reins dual-slot upgrader, automatic rollback, CLI personas, and POSIX installer', () => {
  it('builds mirror URLs across prefix proxies, repository mirrors, and templates', async () => {
    expect(buildReleaseAssetUrl('dqrcsc/deepseek-harness', 'releases/latest/download/latest.json')).toBe(
      'https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json',
    )
    expect(
      buildReleaseAssetUrl('dqrcsc/deepseek-harness', 'releases/latest/download/latest.json', 'https://ghfast.top/'),
    ).toBe('https://ghfast.top/https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json')
    expect(
      buildReleaseAssetUrl(
        'dqrcsc/deepseek-harness',
        'releases/latest/download/latest.json',
        'http://127.0.0.1:9000/dqrcsc/deepseek-harness',
      ),
    ).toBe('http://127.0.0.1:9000/dqrcsc/deepseek-harness/releases/latest/download/latest.json')
    expect(
      buildReleaseAssetUrl(
        'dqrcsc/deepseek-harness',
        'releases/latest/download/latest.json',
        'https://proxy.internal/fetch?target={url}',
      ),
    ).toBe(
      'https://proxy.internal/fetch?target=https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json',
    )

    let requestedUrl = ''
    await fetchReleaseManifest({
      repo: 'dqrcsc/deepseek-harness',
      version: 'v1.2.0',
      fetchImpl: async (url) => {
        requestedUrl = url
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            editionVersion: 'v1.2.0',
            tag: 'reins-v1.2.0',
            dshCoreVersion: '0.2.2-rc.2',
            commit: 'abcdef123456',
            publishedAt: '2026-11-16T00:00:00.000Z',
            assets: {},
          }),
          { status: 200 },
        )
      },
    })
    expect(requestedUrl).toBe('https://github.com/dqrcsc/deepseek-harness/releases/download/reins-v1.2.0/latest.json')
  })

  it('upgrades atomically, prunes third-oldest slots, auto-rolls back on failed health check, and supports manual rollback', async () => {
    const rootDir = createTempDir('reins-upgrade-')
    const archiveBuildDir = createTempDir('reins-archives-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')

    seedSyntheticSlot(paths.releasesDir, 'v0.9.0', 'darwin-arm64', 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    const config = readReinsConfig(paths.configFile)

    const buildArchive = async (ver: string): Promise<{ file: string; path: string; sha256: string; bytes: number }> => {
      const stageParent = join(archiveBuildDir, `stage-${ver}`)
      const slotDir = seedSyntheticSlot(stageParent, ver, 'darwin-arm64', 'darwin')
      const file = `reins-${ver}-darwin-arm64.tar.gz`
      const archivePath = join(archiveBuildDir, file)
      await createTar({ gzip: true, cwd: slotDir, file: archivePath, portable: true }, ['release.json', 'node', 'app', 'supervisor'])
      const sha256 = await sha256File(archivePath)
      const bytes = readFileSync(archivePath).byteLength
      return { file, path: archivePath, sha256, bytes }
    }

    const v110 = await buildArchive('v1.1.0')
    const v120Bad = await buildArchive('v1.2.0')

    let activeManifest: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.1.0',
      tag: 'reins-v1.1.0',
      dshCoreVersion: '0.2.2-rc.2',
      commit: '111111111111',
      publishedAt: '2026-11-16T01:00:00.000Z',
      assets: {
        'darwin-arm64': { file: v110.file, sha256: v110.sha256, bytes: v110.bytes },
      },
    }

    const archiveMap = new Map<string, string>([
      [v110.file, v110.path],
      [v120Bad.file, v120Bad.path],
    ])

    const mockFetch: FetchLike = async (url: string): Promise<Response> => {
      if (url.endsWith('/latest.json')) {
        return new Response(JSON.stringify(activeManifest), { status: 200 })
      }
      const matched = [...archiveMap.entries()].find(([name]) => url.endsWith(`/${name}`))
      if (matched !== undefined) {
        return new Response(readFileSync(matched[1]), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const bootState: {
      runningVersion: string | undefined
      failVersionBoot: string | undefined
    } = {
      runningVersion: 'v1.0.0',
      failVersionBoot: undefined,
    }
    const hooks: DaemonTransactionHooks = {
      isRunning: () => bootState.runningVersion !== undefined,
      stop: async () => {
        bootState.runningVersion = undefined
      },
      startAndVerify: async () => {
        const current = readCurrentVersion(paths.currentFile)
        if (current !== undefined && current === bootState.failVersionBoot) {
          throw new Error(`Simulated startup failure in ${current}`)
        }
        bootState.runningVersion = current
      },
      syncShims: () => {
        syncCommandShims(paths, config, { env: { PATH: '' }, platform: 'darwin' })
      },
    }

    const checkRes = await performUpgrade({
      paths,
      config,
      hooks,
      checkOnly: true,
      targetOverride: 'darwin-arm64',
      fetchImpl: mockFetch,
      platform: 'darwin',
    })
    expect(checkRes.outcome).toBe('update-available')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.0.0')

    const upgradeRes = await performUpgrade({
      paths,
      config,
      hooks,
      targetOverride: 'darwin-arm64',
      fetchImpl: mockFetch,
      platform: 'darwin',
    })
    expect(upgradeRes.outcome).toBe('upgraded')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.1.0')
    expect(bootState.runningVersion).toBe('v1.1.0')
    expect(existsSync(join(paths.releasesDir, 'v0.9.0'))).toBe(false)
    expect(existsSync(join(paths.releasesDir, 'v1.0.0'))).toBe(true)
    expect(existsSync(join(paths.releasesDir, 'v1.1.0'))).toBe(true)

    // Simulate a broken v1.2.0 release failing the 15s health check -> must auto-rollback to v1.1.0!
    activeManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.2.0',
      tag: 'reins-v1.2.0',
      dshCoreVersion: '0.2.2-rc.2',
      commit: '222222222222',
      publishedAt: '2026-11-16T02:00:00.000Z',
      assets: {
        'darwin-arm64': { file: v120Bad.file, sha256: v120Bad.sha256, bytes: v120Bad.bytes },
      },
    }
    bootState.failVersionBoot = 'v1.2.0'
    await expect(
      performUpgrade({
        paths,
        config,
        hooks,
        targetOverride: 'darwin-arm64',
        fetchImpl: mockFetch,
        platform: 'darwin',
      }),
    ).rejects.toThrow(/automatically rolled back to v1\.1\.0/u)
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.1.0')
    expect(bootState.runningVersion).toBe('v1.1.0')
    expect(existsSync(join(paths.releasesDir, 'v1.2.0'))).toBe(false)

    // Manual rollback from v1.1.0 -> v1.0.0
    const rollbackRes = await performRollback(paths, hooks, { platform: 'darwin' })
    expect(rollbackRes.fromVersion).toBe('v1.1.0')
    expect(rollbackRes.toVersion).toBe('v1.0.0')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.0.0')
    expect(bootState.runningVersion).toBe('v1.0.0')
  })

  it('adapts CLI output to brand aliases, updates config/aliases, and preserves data/ on default uninstall', async () => {
    const rootDir = createTempDir('reins-cli-')
    const fakeHome = createTempDir('reins-cli-home-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    mkdirSync(paths.dataDir, { recursive: true })
    const sessionSentinel = join(paths.dataDir, 'keep-session.jsonl')
    writeFileSync(sessionSentinel, '{"ok":true}\n', 'utf8')

    const runCapture = async (argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = ''
      let stderr = ''
      const code = await runReinsCli(argv, {
        env: { PATH: paths.binDir },
        platform: 'darwin',
        userHome: fakeHome,
        stdout: (t) => { stdout += t },
        stderr: (t) => { stderr += t },
      })
      return { code, stdout, stderr }
    }

    const loomVer = await runCapture(['--invoked-as', 'loom', '--root', rootDir, 'version'])
    expect(loomVer.code).toBe(0)
    expect(loomVer.stdout).toContain('灵枢 Loom v1.0.0')

    const lumenHelp = await runCapture(['--invoked-as', 'lumen', '--root', rootDir, 'help'])
    expect(lumenHelp.code).toBe(0)
    expect(lumenHelp.stdout).toContain('澄明 Lumen')
    expect(lumenHelp.stdout).toContain('lumen upgrade')

    const setPort = await runCapture(['--root', rootDir, 'config', 'set', 'port', '3290'])
    expect(setPort.code).toBe(0)
    const getPort = await runCapture(['--root', rootDir, 'config', 'get', 'port'])
    expect(getPort.stdout.trim()).toBe('3290')

    const disableAlias = await runCapture(['--root', rootDir, 'alias', 'disable', 'lumen'])
    expect(disableAlias.code).toBe(0)
    expect(existsSync(join(paths.binDir, 'reins'))).toBe(true)
    expect(existsSync(join(paths.binDir, 'loom'))).toBe(true)
    expect(existsSync(join(paths.binDir, 'lumen'))).toBe(false)

    // Default uninstall preserves data/
    const uninstallKeep = await runCapture(['--root', rootDir, 'uninstall'])
    expect(uninstallKeep.code).toBe(0)
    expect(existsSync(sessionSentinel)).toBe(true)
    expect(existsSync(paths.releasesDir)).toBe(false)

    // --purge-data without --yes on non-TTY refuses destructive deletion
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    if (!process.stdin.isTTY) {
      const refused = await runCapture(['--root', rootDir, 'uninstall', '--purge-data'])
      expect(refused.code).toBe(1)
      expect(existsSync(sessionSentinel)).toBe(true)
    }

    // --purge-data --yes deletes rootDir including data/
    const purged = await runCapture(['--root', rootDir, 'uninstall', '--purge-data', '--yes'])
    expect(purged.code).toBe(0)
    expect(existsSync(sessionSentinel)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'executes install.sh end-to-end against a local HTTP release mirror with SHA-256 verification',
    async () => {
      const installRoot = createTempDir('reins-sh-home-')
      const buildDir = createTempDir('reins-sh-build-')
      const slotSource = seedSyntheticSlot(join(buildDir, 'slots'), 'v1.0.0', 'darwin-arm64', 'darwin')
      const archiveName = 'reins-v1.0.0-darwin-arm64.tar.gz'
      const archivePath = join(buildDir, archiveName)
      await createTar(
        { gzip: true, cwd: slotSource, file: archivePath, portable: true },
        ['release.json', 'node', 'app', 'supervisor'],
      )
      const archiveSha = await sha256File(archivePath)
      const archiveBytes = readFileSync(archivePath).byteLength

      const latest: LatestReleaseManifest = {
        schemaVersion: 1,
        editionVersion: 'v1.0.0',
        tag: 'reins-v1.0.0',
        dshCoreVersion: '0.2.2-rc.2',
        commit: 'abcdef123456',
        publishedAt: '2026-11-16T03:00:00.000Z',
        assets: {
          'darwin-arm64': { file: archiveName, sha256: archiveSha, bytes: archiveBytes },
        },
      }

      const server: HttpServer = createHttpServer((req, res) => {
        if (req.url?.endsWith('/latest.json') === true) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(latest, null, 2))
          return
        }
        if (req.url?.endsWith(`/${archiveName}`) === true) {
          res.writeHead(200, { 'Content-Type': 'application/gzip' })
          res.end(readFileSync(archivePath))
          return
        }
        res.writeHead(404)
        res.end('not found')
      })

      const serverPort = await new Promise<number>((resolvePort, rejectPort) => {
        server.once('error', rejectPort)
        server.listen({ host: '127.0.0.1', port: 0 }, () => {
          const addr = server.address()
          if (addr === null || typeof addr === 'string') {
            rejectPort(new Error('Expected TCP port'))
            return
          }
          resolvePort(addr.port)
        })
      })
      cleanupTasks.push(
        () =>
          new Promise<void>((resolveClose) => {
            server.close(() => {
              resolveClose()
            })
          }),
      )

      const run = await new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
        (resolveRun, rejectRun) => {
          const child = spawn('bash', [join(repoRoot, 'scripts', 'reins', 'install.sh')], {
            env: {
              ...process.env,
              REINS_HOME: installRoot,
              REINS_TARGET: 'darwin-arm64',
              REINS_GITHUB_MIRROR: `http://127.0.0.1:${String(serverPort)}/dqrcsc/deepseek-harness`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk
          })
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk
          })
          child.once('error', rejectRun)
          child.once('close', (status) => {
            resolveRun({ status, stdout, stderr })
          })
        },
      )
      expect(run.status, `install.sh failed:\nstdout=${run.stdout}\nstderr=${run.stderr}`).toBe(0)
      expect(run.stdout).toContain('postinstall-stub-ok')
      expect(readCurrentVersion(join(installRoot, 'current'))).toBe('v1.0.0')
      expect(existsSync(join(installRoot, 'releases', 'v1.0.0', 'release.json'))).toBe(true)
    },
  )

  it('automatically fails over to built-in and configured fallback mirrors on manifest or archive failure', async () => {
    expect(
      buildFallbackReleaseAssetUrl(
        'dqrcsc/deepseek-harness',
        'releases/latest/download/latest.json',
        'http://203.0.113.10:18080/reins/',
      ),
    ).toBe('http://203.0.113.10:18080/reins/releases/latest/download/latest.json')
    expect(
      buildReleaseAssetUrl(
        'dqrcsc/deepseek-harness',
        'releases/latest/download/latest.json',
        'http://203.0.113.10:18080/reins/{path}',
      ),
    ).toBe('http://203.0.113.10:18080/reins/releases/latest/download/latest.json')
    expect(
      resolveEffectiveFallbackMirror({
        builtInFallback: 'http://203.0.113.10:18080/reins/',
      }),
    ).toBe('http://203.0.113.10:18080/reins')
    expect(
      resolveEffectiveFallbackMirror({
        configFallback: FALLBACK_MIRROR_DISABLED,
        builtInFallback: 'http://203.0.113.10:18080/reins',
      }),
    ).toBeUndefined()

    const rootDir = createTempDir('reins-fallback-')
    const archiveBuildDir = createTempDir('reins-fallback-archives-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    const builtInMirror = 'http://203.0.113.10:18080/reins'

    seedSyntheticSlot(paths.releasesDir, 'v1.0.0', 'darwin-arm64', 'darwin', builtInMirror)
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    const config = readReinsConfig(paths.configFile)

    const buildArchive = async (ver: string): Promise<{ file: string; path: string; sha256: string; bytes: number }> => {
      const stageParent = join(archiveBuildDir, `stage-${ver}`)
      const slotDir = seedSyntheticSlot(stageParent, ver, 'darwin-arm64', 'darwin', builtInMirror)
      const file = `reins-${ver}-darwin-arm64.tar.gz`
      const archivePath = join(archiveBuildDir, file)
      await createTar({ gzip: true, cwd: slotDir, file: archivePath, portable: true }, ['release.json', 'node', 'app', 'supervisor'])
      const sha256 = await sha256File(archivePath)
      const bytes = readFileSync(archivePath).byteLength
      return { file, path: archivePath, sha256, bytes }
    }

    const v110 = await buildArchive('v1.1.0')
    const v120 = await buildArchive('v1.2.0')

    const makeHooks = (): DaemonTransactionHooks => ({
      isRunning: () => false,
      stop: async () => {},
      startAndVerify: async () => {},
      syncShims: () => {
        syncCommandShims(paths, config, { env: { PATH: '' }, platform: 'darwin' })
      },
    })

    // Case 1: Built-in CVM mirror is tried FIRST and succeeds directly without hitting GitHub.
    const manifestV110: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.1.0',
      tag: 'reins-v1.1.0',
      dshCoreVersion: '0.2.3-alpha.3',
      commit: '111111111111',
      publishedAt: '2026-12-03T00:00:00.000Z',
      assets: {
        'darwin-arm64': { file: v110.file, sha256: v110.sha256, bytes: v110.bytes },
      },
    }
    const requestedUrlsCase1: string[] = []
    const fallbackEventsCase1: FallbackAttemptEvent[] = []
    const fetchCase1: FetchLike = async (url: string): Promise<Response> => {
      requestedUrlsCase1.push(url)
      if (url.startsWith('https://github.com/')) {
        throw new Error('connect ETIMEDOUT github.com')
      }
      if (url === `${builtInMirror}/releases/latest/download/latest.json`) {
        return new Response(JSON.stringify(manifestV110), { status: 200 })
      }
      if (url === `${builtInMirror}/releases/download/reins-v1.1.0/${v110.file}`) {
        return new Response(readFileSync(v110.path), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const res1 = await performUpgrade({
      paths,
      config,
      hooks: makeHooks(),
      targetOverride: 'darwin-arm64',
      fetchImpl: fetchCase1,
      platform: 'darwin',
      onFallback: (event) => {
        fallbackEventsCase1.push(event)
      },
    })
    expect(res1.outcome).toBe('upgraded')
    expect(res1.usedFallback).toBe(false)
    expect(res1.resolvedSource).toBe(builtInMirror)
    expect(fallbackEventsCase1).toHaveLength(0)
    expect(requestedUrlsCase1).toEqual([
      `${builtInMirror}/releases/latest/download/latest.json`,
      `${builtInMirror}/releases/download/reins-v1.1.0/${v110.file}`,
    ])

    // Case 2: CVM primary serves manifest OK, but returns corrupted archive -> automatically fails over to GitHub fallback for archive.
    const manifestV120: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.2.0',
      tag: 'reins-v1.2.0',
      dshCoreVersion: '0.2.3-alpha.3',
      commit: '222222222222',
      publishedAt: '2026-12-03T01:00:00.000Z',
      assets: {
        'darwin-arm64': { file: v120.file, sha256: v120.sha256, bytes: v120.bytes },
      },
    }
    const fallbackEventsCase2: FallbackAttemptEvent[] = []
    const fetchCase2: FetchLike = async (url: string): Promise<Response> => {
      if (url === `${builtInMirror}/releases/latest/download/latest.json`) {
        return new Response(JSON.stringify(manifestV120), { status: 200 })
      }
      if (url === `${builtInMirror}/releases/download/reins-v1.2.0/${v120.file}`) {
        return new Response(Buffer.from('corrupted-payload'), { status: 200 })
      }
      if (url === `https://github.com/dqrcsc/deepseek-harness/releases/download/reins-v1.2.0/${v120.file}`) {
        return new Response(readFileSync(v120.path), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const res2 = await performUpgrade({
      paths,
      config,
      hooks: makeHooks(),
      targetOverride: 'darwin-arm64',
      fetchImpl: fetchCase2,
      platform: 'darwin',
      onFallback: (event) => {
        fallbackEventsCase2.push(event)
      },
    })
    expect(res2.outcome).toBe('upgraded')
    expect(res2.targetVersion).toBe('v1.2.0')
    expect(res2.usedFallback).toBe(true)
    expect(res2.resolvedSource).toBe('GitHub')
    expect(fallbackEventsCase2).toHaveLength(1)
    expect(fallbackEventsCase2[0]?.stage).toBe('archive')

    // Case 3: Disabling fallbackMirror with "off" skips the CVM mirror and hits GitHub directly.
    await expect(
      performUpgrade({
        paths,
        config,
        hooks: makeHooks(),
        checkOnly: true,
        fallbackMirrorOverride: 'off',
        fetchImpl: fetchCase1,
        platform: 'darwin',
      }),
    ).rejects.toThrow(/ETIMEDOUT/u)

    // Case 4: fetchReleaseManifestWithSource reports CVM primary metadata accurately and falls back to GitHub when CVM fails.
    const manifestWithSource = await fetchReleaseManifestWithSource({
      repo: 'dqrcsc/deepseek-harness',
      fallbackMirrors: [builtInMirror],
      fetchImpl: fetchCase1,
    })
    expect(manifestWithSource.source.isFallback).toBe(false)
    expect(manifestWithSource.source.label).toBe(builtInMirror)

    const manifestFallbackToGitHub = await fetchReleaseManifestWithSource({
      repo: 'dqrcsc/deepseek-harness',
      fallbackMirrors: [builtInMirror],
      fetchImpl: async (url: string): Promise<Response> => {
        if (url.startsWith(builtInMirror)) throw new Error('CVM unreachable')
        if (url === 'https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json') {
          return new Response(JSON.stringify(manifestV120), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    expect(manifestFallbackToGitHub.source.isFallback).toBe(true)
    expect(manifestFallbackToGitHub.source.label).toBe('GitHub')
  })

  it('manages fallbackMirror via CLI config, checks both sources in doctor, and injects installer defaults', async () => {
    const rootDir = createTempDir('reins-fallback-cli-')
    const fakeHome = createTempDir('reins-fallback-home-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    const builtInMirror = 'http://203.0.113.10:18080/reins'
    const freePort = await allocateTestPort()
    seedSyntheticSlot(paths.releasesDir, 'v1.0.0', 'darwin-arm64', 'darwin', builtInMirror)
    writeCurrentVersion(paths.currentFile, 'v1.0.0')
    writeReinsConfig(paths.configFile, {
      ...readReinsConfig(paths.configFile),
      port: freePort,
    })

    const runCapture = async (
      argv: readonly string[],
      fetchImpl?: FetchLike,
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = ''
      let stderr = ''
      const code = await runReinsCli(argv, {
        env: { PATH: paths.binDir },
        platform: 'darwin',
        userHome: fakeHome,
        stdout: (t) => { stdout += t },
        stderr: (t) => { stderr += t },
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      })
      return { code, stdout, stderr }
    }

    const listDefault = await runCapture(['--root', rootDir, 'config', 'list'])
    expect(listDefault.code).toBe(0)
    expect(listDefault.stdout).toContain(`${builtInMirror} (built-in)`)

    const setCustom = await runCapture([
      '--root',
      rootDir,
      'config',
      'set',
      'fallbackMirror',
      'https://mirror.example.com/reins/',
    ])
    expect(setCustom.code).toBe(0)
    const getCustom = await runCapture(['--root', rootDir, 'config', 'get', 'fallbackMirror'])
    expect(getCustom.stdout.trim()).toBe('https://mirror.example.com/reins')

    const setOff = await runCapture(['--root', rootDir, 'config', 'set', 'fallbackMirror', 'off'])
    expect(setOff.code).toBe(0)
    expect(readReinsConfig(paths.configFile).fallbackMirror).toBe(FALLBACK_MIRROR_DISABLED)

    const clearFallback = await runCapture(['--root', rootDir, 'config', 'set', 'fallbackMirror', 'clear'])
    expect(clearFallback.code).toBe(0)
    expect(readReinsConfig(paths.configFile).fallbackMirror).toBeUndefined()

    const doctorFetch: FetchLike = async (url: string): Promise<Response> => {
      if (url.startsWith('https://github.com/')) {
        throw new Error('blocked github')
      }
      if (url === `${builtInMirror}/releases/latest/download/latest.json`) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            editionVersion: 'v1.0.9',
            tag: 'reins-v1.0.9',
            dshCoreVersion: '0.2.3-alpha.3',
            commit: 'abcdef123456',
            publishedAt: '2026-12-03T00:00:00.000Z',
            assets: {},
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }
    const doctorRes = await runCapture(['--root', rootDir, 'doctor'], doctorFetch)
    expect(doctorRes.code).toBe(0)
    expect(doctorRes.stdout).toContain('GitHub 更新源连通性: 无法连接')
    expect(doctorRes.stdout).toContain(`优先镜像更新源 (CVM)连通性: 可访问 ${builtInMirror} (最新发版 v1.0.9)`)

    const setAutoOff = await runCapture(['--root', rootDir, 'config', 'set', 'autoUpdate', 'false'])
    expect(setAutoOff.code).toBe(0)
    expect(readReinsConfig(paths.configFile).autoUpdate).toBe(false)
    const setInterval = await runCapture(['--root', rootDir, 'config', 'set', 'updateCheckIntervalMinutes', '60'])
    expect(setInterval.code).toBe(0)
    expect(readReinsConfig(paths.configFile).updateCheckIntervalMinutes).toBe(60)

    const shTemplate = readFileSync(join(repoRoot, 'scripts', 'reins', 'install.sh'), 'utf8')
    const ps1Template = readFileSync(join(repoRoot, 'scripts', 'reins', 'install.ps1'), 'utf8')
    const injectedSh = injectInstallerDefaultFallback(shTemplate, `${builtInMirror}/`, 'sh')
    const injectedPs1 = injectInstallerDefaultFallback(ps1Template, `${builtInMirror}/`, 'ps1')
    expect(injectedSh).toContain(`REINS_DEFAULT_FALLBACK_MIRROR='${builtInMirror}'`)
    expect(injectedPs1).toContain(`$DefaultFallbackMirror = '${builtInMirror}'`)
    expect(() => injectInstallerDefaultFallback(shTemplate, 'ftp://invalid', 'sh')).toThrow(/Invalid fallbackMirror/u)
  })

  it.skipIf(process.platform === 'win32')(
    'executes injected install.sh end-to-end with automatic failover from dead primary to built-in fallback mirror',
    async () => {
      const installRoot = createTempDir('reins-sh-fallback-home-')
      const buildDir = createTempDir('reins-sh-fallback-build-')
      const deadPort = await allocateTestPort()
      const slotSource = seedSyntheticSlot(join(buildDir, 'slots'), 'v1.0.9', 'darwin-arm64', 'darwin')
      const archiveName = 'reins-v1.0.9-darwin-arm64.tar.gz'
      const archivePath = join(buildDir, archiveName)
      await createTar(
        { gzip: true, cwd: slotSource, file: archivePath, portable: true },
        ['release.json', 'node', 'app', 'supervisor'],
      )
      const archiveSha = await sha256File(archivePath)
      const archiveBytes = readFileSync(archivePath).byteLength

      const latest: LatestReleaseManifest = {
        schemaVersion: 1,
        editionVersion: 'v1.0.9',
        tag: 'reins-v1.0.9',
        dshCoreVersion: '0.2.3-alpha.3',
        commit: 'fedcba654321',
        publishedAt: '2026-12-03T04:00:00.000Z',
        assets: {
          'darwin-arm64': { file: archiveName, sha256: archiveSha, bytes: archiveBytes },
        },
      }

      const server: HttpServer = createHttpServer((req, res) => {
        if (req.url === '/reins/releases/latest/download/latest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(latest, null, 2))
          return
        }
        if (req.url === `/reins/releases/download/reins-v1.0.9/${archiveName}`) {
          res.writeHead(200, { 'Content-Type': 'application/gzip' })
          res.end(readFileSync(archivePath))
          return
        }
        res.writeHead(404)
        res.end('not found')
      })

      const serverPort = await new Promise<number>((resolvePort, rejectPort) => {
        server.once('error', rejectPort)
        server.listen({ host: '127.0.0.1', port: 0 }, () => {
          const addr = server.address()
          if (addr === null || typeof addr === 'string') {
            rejectPort(new Error('Expected TCP port'))
            return
          }
          resolvePort(addr.port)
        })
      })
      cleanupTasks.push(
        () =>
          new Promise<void>((resolveClose) => {
            server.close(() => {
              resolveClose()
            })
          }),
      )

      const fallbackBaseUrl = `http://127.0.0.1:${String(serverPort)}/reins`
      const injectedInstaller = join(buildDir, 'install.sh')
      writeFileSync(
        injectedInstaller,
        injectInstallerDefaultFallback(
          readFileSync(join(repoRoot, 'scripts', 'reins', 'install.sh'), 'utf8'),
          fallbackBaseUrl,
          'sh',
        ),
        { encoding: 'utf8', mode: 0o755 },
      )

      const run = await new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
        (resolveRun, rejectRun) => {
          const child = spawn('bash', [injectedInstaller], {
            env: {
              ...process.env,
              REINS_HOME: installRoot,
              REINS_TARGET: 'darwin-arm64',
              REINS_GITHUB_MIRROR: `http://127.0.0.1:${String(deadPort)}/dqrcsc/deepseek-harness`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk
          })
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk
          })
          child.once('error', rejectRun)
          child.once('close', (status) => {
            resolveRun({ status, stdout, stderr })
          })
        },
      )
      expect(run.status, `install.sh failover failed:\nstdout=${run.stdout}\nstderr=${run.stderr}`).toBe(0)
      expect(run.stderr).toContain('自动切换至备选源')
      expect(run.stdout).toContain('postinstall-stub-ok')
      expect(readCurrentVersion(join(installRoot, 'current'))).toBe('v1.0.9')
    },
  )

  it('silently detects, downloads, and stages updates in supervisor and hands off on update-apply.signal', async () => {
    const rootDir = createTempDir('reins-sup-autoupdate-')
    const archiveBuildDir = createTempDir('reins-sup-autoupdate-archives-')
    const paths = resolveReinsPaths(rootDir)
    const port = await allocateTestPort()
    const cvmMirror = 'http://203.0.113.50:18080/reins'
    seedSyntheticSlot(paths.releasesDir, 'v1.0.9', 'darwin-arm64', process.platform, cvmMirror)
    writeCurrentVersion(paths.currentFile, 'v1.0.9')
    writeReinsConfig(paths.configFile, {
      port,
      host: '127.0.0.1',
      enabledAliases: ['loom', 'lumen'],
      repo: 'dqrcsc/deepseek-harness',
      autoUpdate: true,
      updateCheckIntervalMinutes: 30,
    })

    const stageParent = join(archiveBuildDir, 'stage-v1.1.0')
    const slotDirV110 = seedSyntheticSlot(stageParent, 'v1.1.0', 'darwin-arm64', process.platform, cvmMirror)
    const archiveFile = 'reins-v1.1.0-darwin-arm64.tar.gz'
    const archivePath = join(archiveBuildDir, archiveFile)
    await createTar({ gzip: true, cwd: slotDirV110, file: archivePath, portable: true }, ['release.json', 'node', 'app', 'supervisor'])
    const archiveSha = await sha256File(archivePath)
    const archiveBytes = readFileSync(archivePath).byteLength

    const manifestV110: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.1.0',
      tag: 'reins-v1.1.0',
      dshCoreVersion: '0.2.3-alpha.3',
      commit: '999999999999',
      publishedAt: '2026-12-05T00:00:00.000Z',
      assets: {
        'darwin-arm64': { file: archiveFile, sha256: archiveSha, bytes: archiveBytes },
      },
    }

    const mockChildScript = join(rootDir, 'mock-child.mjs')
    writeFileSync(
      mockChildScript,
      [
        `console.log("  dsh web: http://127.0.0.1:${String(port)}/?token=autoupdate_test")`,
        'const timer = setInterval(() => {}, 1000)',
        'process.on("SIGTERM", () => { clearInterval(timer); process.exit(0) })',
        '',
      ].join('\n'),
      'utf8',
    )

    let applyHandoff: { readonly fromVersion: string; readonly toVersion: string } | undefined
    const requestedUrls: string[] = []
    const supPromise = runSupervisor({
      rootDir,
      nodeExecutableOverride: process.execPath,
      childArgsOverride: [mockChildScript],
      childEnvOverride: buildDaemonChildEnv(paths, { PATH: process.env.PATH ?? '' }, 'linux'),
      autoUpdateOverride: true,
      initialUpdateCheckDelayMs: 30,
      updateCheckIntervalMs: 60_000,
      updateTargetOverride: 'darwin-arm64',
      fetchImpl: async (url: string): Promise<Response> => {
        requestedUrls.push(url)
        if (url === `${cvmMirror}/releases/latest/download/latest.json`) {
          return new Response(JSON.stringify(manifestV110), { status: 200 })
        }
        if (url === `${cvmMirror}/releases/download/reins-v1.1.0/${archiveFile}`) {
          return new Response(readFileSync(archivePath), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
      onApplyUpgradeOverride: (event) => {
        applyHandoff = event
      },
    })

    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      const state = readReinsUpdateState(paths.updateStateFile)
      if (state?.phase === 'ready') break
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50))
    }

    const readyState = readReinsUpdateState(paths.updateStateFile)
    expect(readyState?.phase).toBe('ready')
    expect(readyState?.currentVersion).toBe('v1.0.9')
    expect(readyState?.targetVersion).toBe('v1.1.0')
    expect(readyState?.resolvedSource).toBe(cvmMirror)
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.0.9')
    expect(requestedUrls).toEqual([
      `${cvmMirror}/releases/latest/download/latest.json`,
      `${cvmMirror}/releases/download/reins-v1.1.0/${archiveFile}`,
    ])

    writeUpdateApplySignal(paths.updateApplySignalFile, 'v1.1.0')
    const exitCode = await supPromise
    expect(exitCode).toBe(0)
    expect(applyHandoff).toEqual({ fromVersion: 'v1.0.9', toVersion: 'v1.1.0' })
    expect(readReinsUpdateState(paths.updateStateFile)?.phase).toBe('installing')
  })

  it('activates staged releases via internal-finish-upgrade and rolls back when health check fails', async () => {
    const rootDir = createTempDir('reins-finish-upgrade-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.0.8', 'darwin-arm64', 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.0.9', 'darwin-arm64', 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.1.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.0.9')

    const healthySupervisorStub = join(rootDir, 'healthy-supervisor.mjs')
    writeFileSync(
      healthySupervisorStub,
      [
        'import { writeFileSync } from "node:fs"',
        `const statusFile = ${JSON.stringify(paths.statusFile)}`,
        `const webUrlFile = ${JSON.stringify(paths.webUrlFile)}`,
        'const now = new Date().toISOString()',
        'writeFileSync(webUrlFile, "http://127.0.0.1:3180/?token=ok\\n")',
        'writeFileSync(statusFile, JSON.stringify({ state: "running", pid: process.pid, host: "127.0.0.1", port: 3180, version: "v1.1.0", baseUrl: "http://127.0.0.1:3180/", startedAt: now, updatedAt: now }))',
        'setTimeout(() => process.exit(0), 2500)',
        '',
      ].join('\n'),
      'utf8',
    )

    let stdout = ''
    const code = await runReinsCli(
      ['--root', rootDir, 'internal-finish-upgrade', '--from', 'v1.0.9', '--to', 'v1.1.0'],
      {
        env: { PATH: '' },
        platform: 'darwin',
        supervisorNodeOverride: process.execPath,
        supervisorScriptOverride: healthySupervisorStub,
        stdout: (text) => { stdout += text },
        stderr: () => {},
      },
    )
    expect(code).toBe(0)
    expect(stdout).toContain('upgraded v1.0.9 -> v1.1.0')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.1.0')
    expect(existsSync(join(paths.releasesDir, 'v1.0.8'))).toBe(false)
    expect(readReinsUpdateState(paths.updateStateFile)?.phase).toBe('idle')
    expect(readReinsUpdateState(paths.updateStateFile)?.currentVersion).toBe('v1.1.0')

    // Clean up stub supervisor process after verifying activation.
    await runReinsCli(['--root', rootDir, 'stop'], { env: { PATH: '' }, platform: 'darwin', stdout: () => {}, stderr: () => {} })
  })

  it('seeds default Reins optional bundles once on fresh and upgraded profiles without re-adding user removals', () => {
    const dataDir = createTempDir('reins-seed-bundles-')
    const first = ensureReinsDefaultBundles(dataDir)
    expect(first.added).toEqual(REINS_DEFAULT_OPTIONAL_BUNDLES)
    const freshManifest = JSON.parse(readFileSync(first.profileManifestPath, 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(freshManifest.dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      ...REINS_DEFAULT_OPTIONAL_BUNDLES,
    ])
    expect(existsSync(join(dataDir, 'profiles', 'web', 'cordis.patch.yml'))).toBe(true)

    // Simulate user disabling Sidechat in Plugins UI: a later restart must respect the removal.
    freshManifest.dsh.profile.bundles = freshManifest.dsh.profile.bundles.filter(
      name => name !== '@deepseek-ai/dsh-client-ui-sidechat',
    )
    writeFileSync(first.profileManifestPath, `${JSON.stringify(freshManifest, null, 2)}\n`, 'utf8')
    const second = ensureReinsDefaultBundles(dataDir)
    expect(second.added).toEqual([])
    const afterRemoval = JSON.parse(readFileSync(first.profileManifestPath, 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(afterRemoval.dsh.profile.bundles).not.toContain('@deepseek-ai/dsh-client-ui-sidechat')

    // Simulate upgrading an existing v1.0.x profile that predates the seeded marker.
    const upgradeDataDir = createTempDir('reins-upgrade-bundles-')
    const profileDir = join(upgradeDataDir, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'package.json'),
      `${JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-cua-bundle'],
          },
        },
      }, null, 2)}\n`,
      'utf8',
    )
    const upgraded = ensureReinsDefaultBundles(upgradeDataDir)
    expect(upgraded.added).toEqual(REINS_DEFAULT_OPTIONAL_BUNDLES)
    const upgradedManifest = JSON.parse(readFileSync(upgraded.profileManifestPath, 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(upgradedManifest.dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-cua-bundle',
      ...REINS_DEFAULT_OPTIONAL_BUNDLES,
    ])
  })

  it('prunes superseded intermediate staged slots when a newer release is staged while preserving current and latest rollback slot', async () => {
    const rootDir = createTempDir('reins-prune-staged-')
    const archiveBuildDir = createTempDir('reins-prune-staged-archives-')
    const paths = resolveReinsPaths(rootDir)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.7', 'darwin-arm64', process.platform)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.8', 'darwin-arm64', process.platform)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.9', 'darwin-arm64', process.platform)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.10', 'darwin-arm64', process.platform)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.11', 'darwin-arm64', process.platform)
    writeCurrentVersion(paths.currentFile, 'v1.0.9')

    const stageParent = join(archiveBuildDir, 'stage-v1.1.0')
    const slotDirV110 = seedSyntheticSlot(stageParent, 'v1.1.0', 'darwin-arm64', process.platform)
    const archiveFile = 'reins-v1.1.0-darwin-arm64.tar.gz'
    const archivePath = join(archiveBuildDir, archiveFile)
    await createTar({ gzip: true, cwd: slotDirV110, file: archivePath, portable: true }, ['release.json', 'node', 'app', 'supervisor'])
    const archiveSha = await sha256File(archivePath)
    const archiveBytes = readFileSync(archivePath).byteLength

    const manifestV110: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.1.0',
      tag: 'reins-v1.1.0',
      dshCoreVersion: '0.2.3-alpha.3',
      commit: '111111111111',
      publishedAt: '2026-12-10T00:00:00.000Z',
      assets: {
        'darwin-arm64': { file: archiveFile, sha256: archiveSha, bytes: archiveBytes },
      },
    }

    const result = await stageReleaseUpdate({
      paths,
      config: {
        port: 3180,
        host: '127.0.0.1',
        enabledAliases: ['loom', 'lumen'],
        repo: 'dqrcsc/deepseek-harness',
      },
      fallbackMirrorOverride: FALLBACK_MIRROR_DISABLED,
      targetOverride: 'darwin-arm64',
      fetchImpl: async (url: string): Promise<Response> => {
        if (url.endsWith('/releases/latest/download/latest.json')) {
          return new Response(JSON.stringify(manifestV110), { status: 200 })
        }
        if (url.endsWith(`/releases/download/reins-v1.1.0/${archiveFile}`)) {
          return new Response(readFileSync(archivePath), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
    })

    expect(result.outcome).toBe('ready')
    expect(result.targetVersion).toBe('v1.1.0')
    expect(existsSync(join(paths.releasesDir, 'v1.1.0'))).toBe(true)
    expect(existsSync(join(paths.releasesDir, 'v1.0.9'))).toBe(true)
    expect(existsSync(join(paths.releasesDir, 'v1.0.8'))).toBe(true)
    expect(existsSync(join(paths.releasesDir, 'v1.0.10'))).toBe(false)
    expect(existsSync(join(paths.releasesDir, 'v1.0.11'))).toBe(false)
    expect(existsSync(join(paths.releasesDir, 'v1.0.7'))).toBe(false)
  })

  it('stages validated changelog.json identically into the packaged release slot', () => {
    const slotDir = createTempDir('reins-changelog-slot-')
    const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), '..', '..', '..')
    const destPath = stageReleaseChangelog(repoRoot, slotDir)
    expect(destPath).toBe(join(slotDir, 'changelog.json'))
    expect(existsSync(destPath)).toBe(true)
    const sourceText = readFileSync(join(repoRoot, REINS_CHANGELOG_SOURCE_REL), 'utf8')
    const stagedText = readFileSync(destPath, 'utf8')
    expect(stagedText).toBe(sourceText)
    const parsed = JSON.parse(stagedText) as { schemaVersion: number; releases: unknown[] }
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.releases.length).toBeGreaterThan(0)
  })

  it('verifyStagedClosureImports rejects missing tsdown chunks and ignores comments', () => {
    const appDir = createTempDir('reins-closure-imports-')
    const workspaceLib = join(appDir, 'node_modules', '@deepseek-ai', 'dsh-workspace', 'lib')
    const commentLib = join(appDir, 'node_modules', '@deepseek-ai', 'dsh-read-aloud', 'lib')
    mkdirSync(workspaceLib, { recursive: true })
    mkdirSync(commentLib, { recursive: true })

    writeFileSync(join(workspaceLib, 'index.js'), 'import { resolvePath } from "./paths-HLGeYjvi.js"\nexport { resolvePath }\n', 'utf8')
    writeFileSync(join(commentLib, 'index.js'), '/** Example:\n * import { x } from "./types.js"\n */\nexport const ok = true\n', 'utf8')

    expect(() => verifyStagedClosureImports(appDir)).toThrow(/paths-HLGeYjvi\.js/u)

    writeFileSync(join(workspaceLib, 'paths-HLGeYjvi.js'), 'export const resolvePath = (p) => p\n', 'utf8')
    const verified = verifyStagedClosureImports(appDir)
    expect(verified.checkedPackages).toBe(2)
    expect(verified.checkedScripts).toBe(3)
  })

  it('assertCleanSmokeDaemonLog rejects plugin activation and module import failures', () => {
    expect(() => {
      assertCleanSmokeDaemonLog([
        '[2026-12-11T06:08:35.352Z] supervisor: launching Web host (v1.3.1) on http://127.0.0.1:3180/',
        'dsh web: http://127.0.0.1:3180/?token=abc',
        '[llm-deepseek-api-key] model listing from https://api.deepseek.com/models failed (LlmError: could not reach); using the bundled catalog',
      ].join('\n'))
    }).not.toThrow()

    expect(() => {
      assertCleanSmokeDaemonLog([
        '[2026-12-11T06:08:35.352Z] supervisor: launching Web host (v1.3.0) on http://127.0.0.1:3180/',
        'dsh: warning: 7 entries did not activate',
        'workspace (@deepseek-ai/dsh-workspace): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module paths-HLGeYjvi.js',
        'dsh web: http://127.0.0.1:3180/?token=abc',
      ].join('\n'))
    }).toThrow(/did not activate/u)
  })

  it('detectCoreStartupFailure catches core Web host and official import failures without false positives', () => {
    expect(detectCoreStartupFailure([
      'dsh web: http://127.0.0.1:3180/?token=abc',
      '[llm-deepseek-api-key] model listing from https://api.deepseek.com/models failed (LlmError: could not reach); keeping the previous catalog',
      'community-plugin (acme-third-party-plugin): pending (waiting for service: customAuth)',
      'optional-official (@deepseek-ai/dsh-optional-helper): pending (waiting for service: optionalPeer)',
    ])).toBeUndefined()

    const coreFailure = detectCoreStartupFailure([
      'dsh: warning: 7 entries did not activate',
      'workspace (@deepseek-ai/dsh-workspace): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module paths-HLGeYjvi.js',
      'session-controller (@deepseek-ai/dsh-api-session-controller): pending (waiting for service: workspaceRegistry)',
    ])
    expect(coreFailure).toContain('@deepseek-ai/dsh-workspace')
    expect(coreFailure).toContain('session-controller')

    const officialImportFailure = detectCoreStartupFailure([
      'workspace-changes (@deepseek-ai/dsh-workspace-changes): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module compare-DAvxc4Kn.js',
    ])
    expect(officialImportFailure).toContain('@deepseek-ai/dsh-workspace-changes')
  })

  it('automatically rolls back internal-finish-upgrade when the new release emits core plugin import failures', async () => {
    const rootDir = createTempDir('reins-core-rollback-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.2.1', 'darwin-arm64', 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.3.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.2.1')

    const stubSupervisor = join(rootDir, 'version-aware-supervisor.mjs')
    writeFileSync(
      stubSupervisor,
      [
        'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"',
        'import { dirname } from "node:path"',
        'const versionIdx = process.argv.indexOf("--version")',
        'const version = versionIdx >= 0 ? process.argv[versionIdx + 1] : "unknown"',
        `const statusFile = ${JSON.stringify(paths.statusFile)}`,
        `const webUrlFile = ${JSON.stringify(paths.webUrlFile)}`,
        `const daemonLogFile = ${JSON.stringify(paths.daemonLogFile)}`,
        'mkdirSync(dirname(statusFile), { recursive: true })',
        'const now = new Date().toISOString()',
        `appendFileSync(daemonLogFile, \`[\${now}] ${SUPERVISOR_LAUNCH_MARKER}\${version}) on http://127.0.0.1:3180/\\n\`)`,
        'if (version === "v1.3.0") {',
        '  appendFileSync(daemonLogFile, "dsh: warning: 7 entries did not activate\\n")',
        '  appendFileSync(daemonLogFile, "workspace (@deepseek-ai/dsh-workspace): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module paths-HLGeYjvi.js\\n")',
        '  writeFileSync(webUrlFile, "http://127.0.0.1:3180/?token=broken\\n")',
        '  writeFileSync(statusFile, JSON.stringify({ state: "running", pid: process.pid, host: "127.0.0.1", port: 3180, version, baseUrl: "http://127.0.0.1:3180/", startedAt: now, updatedAt: now, startupError: "Core Web host plugin(s) failed to activate: workspace (@deepseek-ai/dsh-workspace): failed to import: Error [ERR_MODULE_NOT_FOUND]" }))',
        '} else {',
        '  // Previous slot v1.2.1 had a non-fatal optional warning yet must still succeed during rollback recovery.',
        '  appendFileSync(daemonLogFile, "workspace-changes (@deepseek-ai/dsh-workspace-changes): failed to import: Error [ERR_MODULE_NOT_FOUND]: compare-DAvxc4Kn.js\\n")',
        '  writeFileSync(webUrlFile, "http://127.0.0.1:3180/?token=ok\\n")',
        '  writeFileSync(statusFile, JSON.stringify({ state: "running", pid: process.pid, host: "127.0.0.1", port: 3180, version, baseUrl: "http://127.0.0.1:3180/", startedAt: now, updatedAt: now }))',
        '}',
        'const keepAlive = setInterval(() => {}, 1000)',
        'process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0) })',
        '',
      ].join('\n'),
      'utf8',
    )

    let stderr = ''
    const code = await runReinsCli(
      ['--root', rootDir, 'internal-finish-upgrade', '--from', 'v1.2.1', '--to', 'v1.3.0'],
      {
        env: { PATH: '' },
        platform: 'darwin',
        supervisorNodeOverride: process.execPath,
        supervisorScriptOverride: stubSupervisor,
        stdout: () => {},
        stderr: (text) => { stderr += text },
      },
    )

    expect(code).toBe(1)
    expect(stderr).toContain('automatically rolled back to v1.2.1')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.2.1')
    expect(existsSync(join(paths.releasesDir, 'v1.3.0'))).toBe(false)
    expect(existsSync(join(paths.releasesDir, 'v1.2.1'))).toBe(true)
    const updateState = readReinsUpdateState(paths.updateStateFile)
    expect(updateState?.phase).toBe('error')
    expect(updateState?.currentVersion).toBe('v1.2.1')

    await runReinsCli(['--root', rootDir, 'stop'], { env: { PATH: '' }, platform: 'darwin', stdout: () => {}, stderr: () => {} })
  })

  it('records startupError in status.json when supervisor observes core plugin import failure before web launch URL', async () => {
    const rootDir = createTempDir('reins-supervisor-startup-err-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    seedSyntheticSlot(paths.releasesDir, 'v1.3.0', 'darwin-arm64', 'darwin')
    writeCurrentVersion(paths.currentFile, 'v1.3.0')
    const port = await allocateTestPort()
    writeReinsConfig(paths.configFile, {
      port,
      host: '127.0.0.1',
      enabledAliases: [],
      repo: 'dqrcsc/deepseek-harness',
    })

    const brokenDshStub = join(rootDir, 'broken-dsh-stub.mjs')
    writeFileSync(
      brokenDshStub,
      [
        'console.error("dsh: warning: 7 entries did not activate")',
        'console.error("workspace (@deepseek-ai/dsh-workspace): failed to import: Error [ERR_MODULE_NOT_FOUND]: paths-HLGeYjvi.js")',
        `console.log("dsh web: http://127.0.0.1:${String(port)}/?token=broken")`,
        'const t = setInterval(() => {}, 1000)',
        'process.on("SIGTERM", () => { clearInterval(t); process.exit(0) })',
        '',
      ].join('\n'),
      'utf8',
    )

    const supervisorPromise = runSupervisor({
      rootDir,
      version: 'v1.3.0',
      nodeExecutableOverride: process.execPath,
      childArgsOverride: [brokenDshStub],
      autoUpdateOverride: false,
    })

    const deadline = Date.now() + 5_000
    let observedStatus = readDaemonStatus(paths.statusFile)
    while (Date.now() < deadline && observedStatus?.state !== 'running') {
      await new Promise(resolveSleep => setTimeout(resolveSleep, 40))
      observedStatus = readDaemonStatus(paths.statusFile)
    }

    expect(observedStatus?.state).toBe('running')
    expect(observedStatus?.startupError).toContain('@deepseek-ai/dsh-workspace')

    writeFileSync(paths.stopSignalFile, 'stop\n', 'utf8')
    const exitCode = await supervisorPromise
    expect(exitCode).toBe(0)
  })

  it('discovers Windows/macOS system proxies, honors NO_PROXY, and redacts credentials', () => {
    const winShared = parseWindowsRegistryProxyOutput([
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;127.*;*.corp.local;<local>',
    ].join('\r\n'))
    expect(winShared).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: 'localhost,127.*,*.corp.local,<local>',
    })

    const winSplit = parseWindowsRegistryProxyOutput([
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=proxy-a.local:8080;https=proxy-b.local:8443;socks=127.0.0.1:1080',
    ].join('\r\n'))
    expect(winSplit).toEqual({
      httpProxy: 'http://proxy-a.local:8080',
      httpsProxy: 'http://proxy-b.local:8443',
    })

    expect(parseWindowsRegistryProxyOutput('    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7890')).toBeUndefined()

    const macParsed = parseMacScutilProxyOutput([
      '<dictionary> {',
      '  ExceptionsList : <array> {',
      '    0 : *.local',
      '    1 : 169.254/16',
      '  }',
      '  HTTPEnable : 1',
      '  HTTPPort : 7890',
      '  HTTPProxy : 127.0.0.1',
      '  HTTPSEnable : 1',
      '  HTTPSPort : 7891',
      '  HTTPSProxy : 127.0.0.1',
      '}',
    ].join('\n'))
    expect(macParsed).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7891',
      noProxy: '*.local,169.254/16',
    })

    expect(shouldBypassProxy(new URL('http://intranet/path'), '<local>')).toBe(true)
    expect(shouldBypassProxy(new URL('http://sub.corp.local/a'), '*.corp.local')).toBe(true)
    expect(shouldBypassProxy(new URL('https://notexample.com/a'), 'example.com')).toBe(false)
    expect(shouldBypassProxy(new URL('https://api.example.com/a'), '.example.com')).toBe(true)
    expect(shouldBypassProxy(new URL('http://169.254.10.2/a'), '169.254/16')).toBe(true)
    expect(shouldBypassProxy(new URL('http://10.20.30.40/a'), '10.*')).toBe(true)
    expect(shouldBypassProxy(new URL('https://example.com:8443/a'), 'example.com:443')).toBe(false)

    expect(redactProxyUrl('http://alice:super-secret@proxy.example.com:8080/')).toBe('http://proxy.example.com:8080')

    // Precedence: explicit config > env > OS system proxy, and `off` disables discovery.
    expect(
      resolveProxyForUrl('https://github.com/dqrcsc/deepseek-harness', {
        configProxy: PROXY_DISABLED,
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        osProxy: { httpsProxy: 'http://127.0.0.1:8888' },
      }),
    ).toEqual({ origin: 'disabled', bypassed: false })

    expect(
      resolveProxyForUrl('https://github.com/dqrcsc/deepseek-harness', {
        configProxy: 'http://user:pass@127.0.0.1:9000',
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      }),
    ).toEqual({ origin: 'config', proxyUrl: 'http://user:pass@127.0.0.1:9000', bypassed: false })

    expect(
      resolveProxyForUrl('https://github.com/dqrcsc/deepseek-harness', {
        env: {},
        osProxy: { httpsProxy: 'http://127.0.0.1:8888' },
      }),
    ).toEqual({ origin: 'system', proxyUrl: 'http://127.0.0.1:8888', bypassed: false })

    expect(
      describeEffectiveProxy({
        configProxy: 'http://alice:pw@127.0.0.1:7890',
        env: {},
      }).summary,
    ).toBe('http://127.0.0.1:7890 (config/REINS_PROXY)')
  })

  it('routes proxied HTTP requests with auth and redirects, and applies dual-path bare-IP/hostname failover', async () => {
    const upstreamPort = await allocateTestPort()
    const upstreamHits: string[] = []
    const upstreamServer: HttpServer = createHttpServer((req, res) => {
      upstreamHits.push(req.url ?? '')
      if (req.url === '/redirect') {
        res.statusCode = 302
        res.setHeader('Location', '/payload')
        res.end()
        return
      }
      if (req.url === '/payload') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, range: req.headers.range ?? null }))
        return
      }
      res.statusCode = 404
      res.end('not found')
    })
    await new Promise<void>((resolveListen) => {
      upstreamServer.listen(upstreamPort, '127.0.0.1', () => { resolveListen() })
    })
    cleanupTasks.push(() => new Promise<void>((resolveClose) => {
      upstreamServer.close(() => { resolveClose() })
    }))

    const proxyPort = await allocateTestPort()
    const proxySawAuth: string[] = []
    const proxyServer: HttpServer = createHttpServer((req, res) => {
      const authHeader = req.headers['proxy-authorization']
      if (typeof authHeader === 'string') proxySawAuth.push(authHeader)
      if (req.url === undefined) {
        res.statusCode = 400
        res.end('missing url')
        return
      }
      const target = new URL(req.url)
      void fetch(target.href, {
        redirect: 'manual',
        headers: typeof req.headers.range === 'string' ? { Range: req.headers.range } : {},
      }).then(async (upstreamRes) => {
        res.statusCode = upstreamRes.status
        const location = upstreamRes.headers.get('location')
        if (location !== null) res.setHeader('Location', location)
        const contentType = upstreamRes.headers.get('content-type')
        if (contentType !== null) res.setHeader('Content-Type', contentType)
        res.end(Buffer.from(await upstreamRes.arrayBuffer()))
      }).catch((err: unknown) => {
        res.statusCode = 502
        res.end(err instanceof Error ? err.message : String(err))
      })
    })
    await new Promise<void>((resolveListen) => {
      proxyServer.listen(proxyPort, '127.0.0.1', () => { resolveListen() })
    })
    cleanupTasks.push(() => new Promise<void>((resolveClose) => {
      proxyServer.close(() => { resolveClose() })
    }))

    const proxyUrl = `http://tester:s3cr3t@127.0.0.1:${String(proxyPort)}`
    const directViaProxyRes = await fetchViaHttpProxy(
      `http://127.0.0.1:${String(upstreamPort)}/redirect`,
      proxyUrl,
      { headers: { Range: 'bytes=0-10' } },
    )
    expect(directViaProxyRes.status).toBe(200)
    expect(await directViaProxyRes.json()).toEqual({ ok: true, range: 'bytes=0-10' })
    expect(proxySawAuth.length).toBe(2)
    expect(proxySawAuth[0]).toBe(`Basic ${Buffer.from('tester:s3cr3t', 'utf8').toString('base64')}`)
    expect(upstreamHits).toEqual(['/redirect', '/payload'])

    // Bare-IP target with auto-discovered proxy tries direct first, then fails over to proxy when direct fails.
    const routes: Array<{ mode: string; reason?: string | undefined }> = []
    const bareIpFailoverFetch = createProxyAwareFetch({
      env: { HTTP_PROXY: `http://127.0.0.1:${String(proxyPort)}` },
      osProxy: {},
      directIpProbeTimeoutMs: 200,
      directFetchImpl: async () => {
        throw new Error('firewall dropped port 18080')
      },
      onRoute: (event) => {
        routes.push({ mode: event.mode, reason: event.reason })
      },
    })
    const failoverRes = await bareIpFailoverFetch(`http://127.0.0.1:${String(upstreamPort)}/payload`)
    expect(failoverRes.status).toBe(200)
    expect(routes[0]?.mode).toBe('direct')
    expect(routes[1]?.mode).toBe('proxy')
    expect(routes[1]?.reason).toContain('firewall dropped')

    // Hostname target with unreachable auto-discovered proxy falls back to direct fetch automatically.
    const deadProxyPort = await allocateTestPort()
    const directFallbackFetch = createProxyAwareFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${String(deadProxyPort)}` },
      osProxy: {},
      directFetchImpl: async () => new Response(JSON.stringify({ directFallback: true }), { status: 200 }),
    })
    const hostFallbackRes = await directFallbackFetch('https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json')
    expect(hostFallbackRes.status).toBe(200)
    expect(await hostFallbackRes.json()).toEqual({ directFallback: true })
  })

  it('resumes interrupted archive downloads via HTTP Range and retries transient Windows directory locks', async () => {
    const rootDir = createTempDir('reins-resume-')
    const archiveBuildDir = createTempDir('reins-resume-archives-')
    const paths = resolveReinsPaths(rootDir)
    seedSyntheticSlot(paths.releasesDir, 'v1.0.11', 'darwin-arm64', process.platform)
    writeCurrentVersion(paths.currentFile, 'v1.0.11')

    const stageParent = join(archiveBuildDir, 'stage-v1.5.0')
    const slotDirV150 = seedSyntheticSlot(stageParent, 'v1.5.0', 'darwin-arm64', process.platform)
    const archiveFile = 'reins-v1.5.0-darwin-arm64.tar.gz'
    const archivePath = join(archiveBuildDir, archiveFile)
    await createTar({ gzip: true, cwd: slotDirV150, file: archivePath, portable: true }, ['release.json', 'node', 'app', 'supervisor'])
    const archiveBytesBuf = readFileSync(archivePath)
    const archiveSha = await sha256File(archivePath)
    const splitAt = Math.floor(archiveBytesBuf.byteLength / 2)

    const manifestV150: LatestReleaseManifest = {
      schemaVersion: 1,
      editionVersion: 'v1.5.0',
      tag: 'reins-v1.5.0',
      dshCoreVersion: '0.2.3-alpha.3',
      commit: '555555555555',
      publishedAt: '2026-12-15T00:00:00.000Z',
      assets: {
        'darwin-arm64': { file: archiveFile, sha256: archiveSha, bytes: archiveBytesBuf.byteLength },
      },
    }

    const receivedRanges: Array<string | null> = []
    let archiveAttempt = 0
    const flakyRangeFetch: FetchLike = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/releases/latest/download/latest.json')) {
        return new Response(JSON.stringify(manifestV150), { status: 200 })
      }
      if (url.endsWith(`/releases/download/reins-v1.5.0/${archiveFile}`)) {
        archiveAttempt += 1
        const headers = new Headers(init?.headers)
        const rangeHeader = headers.get('range')
        receivedRanges.push(rangeHeader)
        if (archiveAttempt === 1) {
          // Stream first half then simulate abrupt TCP drop on the next pull.
          let sentFirstHalf = false
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sentFirstHalf) {
                sentFirstHalf = true
                controller.enqueue(new Uint8Array(archiveBytesBuf.subarray(0, splitAt)))
                return
              }
              controller.error(new Error('simulated mid-download drop'))
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(archiveBytesBuf.byteLength) },
          })
        }
        const match = /^bytes=(\d+)-$/u.exec(rangeHeader ?? '')
        const start = match !== null ? Number.parseInt(match[1] ?? '0', 10) : 0
        const slice = archiveBytesBuf.subarray(start)
        return new Response(slice, {
          status: start > 0 ? 206 : 200,
          headers: {
            'content-length': String(slice.byteLength),
            ...(start > 0
              ? { 'content-range': `bytes ${String(start)}-${String(archiveBytesBuf.byteLength - 1)}/${String(archiveBytesBuf.byteLength)}` }
              : {}),
          },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const baseConfig = {
      port: 3180,
      host: '127.0.0.1',
      enabledAliases: ['loom', 'lumen'] as const,
      repo: 'dqrcsc/deepseek-harness',
    }

    // Attempt 1 drops mid-transfer and preserves the verified partial cache on disk.
    await expect(
      stageReleaseUpdate({
        paths,
        config: baseConfig,
        fallbackMirrorOverride: FALLBACK_MIRROR_DISABLED,
        targetOverride: 'darwin-arm64',
        fetchImpl: flakyRangeFetch,
      }),
    ).rejects.toThrow(/simulated mid-download drop/u)

    const partialFile = join(paths.releasesDir, `.partial-v1.5.0--${archiveFile}`)
    expect(existsSync(partialFile)).toBe(true)
    expect(readFileSync(partialFile).byteLength).toBe(splitAt)

    // Attempt 2 sends Range header, appends the remaining bytes, verifies SHA-256, and cleans up partial artifacts.
    const resumed = await stageReleaseUpdate({
      paths,
      config: baseConfig,
      fallbackMirrorOverride: FALLBACK_MIRROR_DISABLED,
      targetOverride: 'darwin-arm64',
      fetchImpl: flakyRangeFetch,
    })
    expect(resumed.outcome).toBe('ready')
    expect(resumed.targetVersion).toBe('v1.5.0')
    expect(receivedRanges).toEqual([null, `bytes=${String(splitAt)}-`])
    expect(existsSync(partialFile)).toBe(false)
    expect(existsSync(`${partialFile}.meta.json`)).toBe(false)
    expect(existsSync(join(paths.releasesDir, 'v1.5.0'))).toBe(true)

    // Transient EPERM/EBUSY directory rename retries succeed without failing on temporary antivirus locks.
    let renameTries = 0
    const sleepCalls: number[] = []
    replaceDirectoryWithRetrySync('/tmp/src', '/tmp/dst', {
      maxAttempts: 4,
      baseDelayMs: 50,
      removeImpl: () => {},
      renameImpl: () => {
        renameTries += 1
        if (renameTries <= 2) {
          const lockErr = new Error('locked by defender') as NodeJS.ErrnoException
          lockErr.code = renameTries === 1 ? 'EPERM' : 'EBUSY'
          throw lockErr
        }
      },
      sleepImpl: (ms) => { sleepCalls.push(ms) },
    })
    expect(renameTries).toBe(3)
    expect(sleepCalls).toEqual([50, 100])

    // Non-lock filesystem errors abort immediately without pointless retries.
    let nonLockTries = 0
    expect(() => {
      replaceDirectoryWithRetrySync('/tmp/src', '/tmp/dst', {
        maxAttempts: 4,
        removeImpl: () => {},
        renameImpl: () => {
          nonLockTries += 1
          const err = new Error('missing source') as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        },
        sleepImpl: () => {},
      })
    }).toThrow(/missing source/u)
    expect(nonLockTries).toBe(1)
  })

  it('activates local staged slots offline in CLI upgrade, separates CVM from GitHub in doctor, and persists proxy config', async () => {
    const rootDir = createTempDir('reins-offline-staged-')
    const fakeHome = createTempDir('reins-offline-home-')
    const paths = resolveReinsPaths(rootDir, {}, 'darwin')
    const builtInMirror = 'http://203.0.113.20:18080/reins'
    const freePort = await allocateTestPort()
    seedSyntheticSlot(paths.releasesDir, 'v1.0.11', 'darwin-arm64', 'darwin', builtInMirror)
    seedSyntheticSlot(paths.releasesDir, 'v1.3.3', 'darwin-arm64', 'darwin', builtInMirror)
    writeCurrentVersion(paths.currentFile, 'v1.0.11')
    writeReinsConfig(paths.configFile, {
      ...readReinsConfig(paths.configFile),
      port: freePort,
    })
    expect(findReadyStagedUpgradeVersion(paths, 'v1.0.11', 'darwin')).toBe('v1.3.3')

    const stubSupervisor = join(rootDir, 'healthy-stub-supervisor.mjs')
    writeFileSync(
      stubSupervisor,
      [
        'import { mkdirSync, writeFileSync } from "node:fs"',
        'import { dirname } from "node:path"',
        'const versionIdx = process.argv.indexOf("--version")',
        'const version = versionIdx >= 0 ? process.argv[versionIdx + 1] : "unknown"',
        `const statusFile = ${JSON.stringify(paths.statusFile)}`,
        `const webUrlFile = ${JSON.stringify(paths.webUrlFile)}`,
        'mkdirSync(dirname(statusFile), { recursive: true })',
        'const now = new Date().toISOString()',
        'writeFileSync(webUrlFile, "http://127.0.0.1:3180/?token=ok\\n")',
        'writeFileSync(statusFile, JSON.stringify({ state: "running", pid: process.pid, host: "127.0.0.1", port: 3180, version, baseUrl: "http://127.0.0.1:3180/", startedAt: now, updatedAt: now }))',
        'const keepAlive = setInterval(() => {}, 1000)',
        'process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0) })',
        '',
      ].join('\n'),
      'utf8',
    )

    const runCli = async (
      argv: readonly string[],
      fetchImpl?: FetchLike,
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = ''
      let stderr = ''
      const code = await runReinsCli(argv, {
        env: { PATH: paths.binDir },
        platform: 'darwin',
        userHome: fakeHome,
        supervisorNodeOverride: process.execPath,
        supervisorScriptOverride: stubSupervisor,
        stdout: (text) => { stdout += text },
        stderr: (text) => { stderr += text },
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      })
      return { code, stdout, stderr }
    }

    // 1. doctor reports CVM failure accurately without silently failing over to GitHub.
    const cvmDeadGithubOkFetch: FetchLike = async (url: string): Promise<Response> => {
      if (url.startsWith(builtInMirror)) {
        throw new Error('cvm port 18080 timed out')
      }
      if (url === 'https://github.com/dqrcsc/deepseek-harness/releases/latest/download/latest.json') {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            editionVersion: 'v1.4.0',
            tag: 'reins-v1.4.0',
            dshCoreVersion: '0.2.3-alpha.3',
            commit: 'e6ff3b2db31e',
            publishedAt: '2026-12-14T16:24:53.000Z',
            assets: {},
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }
    const doctorRes = await runCli(['--root', rootDir, 'doctor'], cvmDeadGithubOkFetch)
    expect(doctorRes.code).toBe(0)
    expect(doctorRes.stdout).toContain('更新代理检测:')
    expect(doctorRes.stdout).toContain(`[WARN] 优先镜像更新源 (CVM)连通性: 无法连接 ${builtInMirror}`)
    expect(doctorRes.stdout).not.toContain('GitHub: fetch failed')
    expect(doctorRes.stdout).toContain('GitHub 更新源连通性: 可访问 dqrcsc/deepseek-harness (最新发版 v1.4.0)')

    // 2. config set/get/list for proxy validates, persists, and redacts credentials.
    const setProxy = await runCli(['--root', rootDir, 'config', 'set', 'proxy', 'http://alice:pw@127.0.0.1:7890/'])
    expect(setProxy.code).toBe(0)
    expect(setProxy.stdout).toContain('http://127.0.0.1:7890')
    expect(setProxy.stdout).not.toContain('pw')
    expect(readReinsConfig(paths.configFile).proxy).toBe('http://alice:pw@127.0.0.1:7890')
    const setProxyOff = await runCli(['--root', rootDir, 'config', 'set', 'proxy', 'off'])
    expect(setProxyOff.code).toBe(0)
    expect(readReinsConfig(paths.configFile).proxy).toBe(PROXY_DISABLED)
    const clearProxy = await runCli(['--root', rootDir, 'config', 'set', 'proxy', 'clear'])
    expect(clearProxy.code).toBe(0)
    expect(readReinsConfig(paths.configFile).proxy).toBeUndefined()

    // 3. status surfaces last updater error diagnostics when no newer staged slot exists; with staged v1.3.3 it guides --staged.
    writeReinsUpdateState(paths.updateStateFile, {
      schemaVersion: 1,
      phase: 'error',
      currentVersion: 'v1.0.11',
      updatedAt: '2026-12-15T06:00:00.000Z',
      error: 'both CVM and GitHub unreachable',
    })
    const statusWithStaged = await runCli(['--root', rootDir, 'status'])
    expect(statusWithStaged.code).toBe(0)
    expect(statusWithStaged.stdout).toContain('待装更新 : v1.3.3')
    expect(statusWithStaged.stdout).toContain('reins upgrade --staged')

    // 4. Plain `reins upgrade` falls back offline to already-staged v1.3.3 when every remote source fails.
    const allDeadFetch: FetchLike = async () => {
      throw new Error('offline corporate network')
    }
    const offlineFallbackUpgrade = await runCli(['--root', rootDir, 'upgrade'], allDeadFetch)
    expect(offlineFallbackUpgrade.code).toBe(0)
    expect(offlineFallbackUpgrade.stdout).toContain('检测到本地已静默下载校验完成的更新版本 v1.3.3')
    expect(offlineFallbackUpgrade.stdout).toContain('v1.0.11 -> v1.3.3 [本地已下载槽位]')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.3.3')

    // Now with no newer staged slot, status surfaces the recorded updater error and `--staged` reports up-to-date without network calls.
    writeReinsUpdateState(paths.updateStateFile, {
      schemaVersion: 1,
      phase: 'error',
      currentVersion: 'v1.3.3',
      updatedAt: '2026-12-15T06:10:00.000Z',
      error: 'CVM timed out on port 18080',
    })
    const statusErr = await runCli(['--root', rootDir, 'status'])
    expect(statusErr.code).toBe(0)
    expect(statusErr.stdout).toContain('更新诊断 : 最近一次后台检查失败 (CVM timed out on port 18080)')

    let unexpectedNetworkCalls = 0
    const stagedNone = await runCli(['--root', rootDir, 'upgrade', '--staged'], async () => {
      unexpectedNetworkCalls += 1
      return new Response('', { status: 500 })
    })
    expect(stagedNone.code).toBe(0)
    expect(unexpectedNetworkCalls).toBe(0)
    expect(stagedNone.stdout).toContain('本地暂无比当前版本 (v1.3.3) 更新的待装槽位')

    // Seed v1.4.0 locally and verify `reins upgrade --staged` activates it completely offline.
    seedSyntheticSlot(paths.releasesDir, 'v1.4.0', 'darwin-arm64', 'darwin', builtInMirror)
    const stagedDirect = await runCli(['--root', rootDir, 'upgrade', '--staged'], async () => {
      unexpectedNetworkCalls += 1
      return new Response('', { status: 500 })
    })
    expect(stagedDirect.code).toBe(0)
    expect(unexpectedNetworkCalls).toBe(0)
    expect(stagedDirect.stdout).toContain('v1.3.3 -> v1.4.0 [本地已下载槽位]')
    expect(readCurrentVersion(paths.currentFile)).toBe('v1.4.0')

    await runCli(['--root', rootDir, 'stop'])
  })

  it('closes single-use proxy and HTTPS CONNECT tunnel sockets promptly after redirects, HEAD, body reads, and non-OK manifest responses', async () => {
    const derLen = (len: number): Buffer => {
      if (len < 128) return Buffer.from([len])
      const hex = len.toString(16).padStart(len > 255 ? 4 : 2, '0')
      const bytes = Buffer.from(hex, 'hex')
      return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes])
    }
    const derTag = (tag: number, ...items: readonly Buffer[]): Buffer => {
      const body = Buffer.concat(items)
      return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const spki = publicKey.export({ type: 'spki', format: 'der' })
    const algId = derTag(0x30, Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]))
    const subject = derTag(0x30, derTag(0x31, derTag(0x30, Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('localhost', 'utf8')))))
    const validity = derTag(0x30, derTag(0x17, Buffer.from('240101000000Z', 'ascii')), derTag(0x17, Buffer.from('350101000000Z', 'ascii')))
    const sanValue = derTag(
      0x30,
      derTag(0x82, Buffer.from('localhost', 'ascii')),
      derTag(0x87, Buffer.from([127, 0, 0, 1])),
    )
    const extensions = derTag(
      0xa3,
      derTag(0x30, derTag(0x30, Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTag(0x04, sanValue))),
    )
    const tbs = derTag(
      0x30,
      Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02]),
      Buffer.from([0x02, 0x01, 0x01]),
      algId,
      subject,
      validity,
      subject,
      spki,
      extensions,
    )
    const signature = sign(null, tbs, privateKey)
    const bitString = derTag(0x03, Buffer.from([0x00]), signature)
    const certDer = derTag(0x30, tbs, algId, bitString)
    const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64')}\n-----END CERTIFICATE-----\n`
    const keyExported = privateKey.export({ type: 'pkcs8', format: 'pem' })
    const keyPem = typeof keyExported === 'string' ? keyExported : keyExported.toString('utf8')

    const seenConnectionHeaders: string[] = []
    const httpsPort = await allocateTestPort()
    const httpsServer: HttpsServer = createHttpsServer({ key: keyPem, cert: certPem }, (req, res) => {
      if (typeof req.headers.connection === 'string') {
        seenConnectionHeaders.push(req.headers.connection.toLowerCase())
      }
      if (req.url === '/redirect') {
        res.statusCode = 302
        res.setHeader('Location', '/payload')
        res.end('redirecting')
        return
      }
      if (req.url === '/payload') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ tunneled: true }))
        return
      }
      res.statusCode = 404
      res.end('x'.repeat(32_768))
    })
    httpsServer.keepAliveTimeout = 60_000
    await new Promise<void>((resolveListen) => {
      httpsServer.listen(httpsPort, '127.0.0.1', () => { resolveListen() })
    })
    cleanupTasks.push(() => new Promise<void>((resolveClose) => {
      httpsServer.closeAllConnections()
      httpsServer.close(() => { resolveClose() })
    }))

    const openProxySockets = new Set<Socket>()
    const openUpstreamTunnels = new Set<Socket>()
    let connectCount = 0
    const proxyPort = await allocateTestPort()
    const proxyServer: HttpServer = createHttpServer((req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ plainUrl: req.url ?? '' }))
    })
    proxyServer.keepAliveTimeout = 60_000
    proxyServer.on('connection', (clientSock) => {
      openProxySockets.add(clientSock)
      clientSock.once('close', () => { openProxySockets.delete(clientSock) })
    })
    proxyServer.on('connect', (req, clientSock, head) => {
      connectCount += 1
      const [rawHost, rawPort] = (req.url ?? '').split(':')
      const targetPort = Number.parseInt(rawPort ?? '443', 10)
      const upstreamSock = netConnect(targetPort, rawHost === 'localhost' ? '127.0.0.1' : (rawHost ?? '127.0.0.1'), () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstreamSock.write(head)
        upstreamSock.pipe(clientSock)
        clientSock.pipe(upstreamSock)
      })
      openUpstreamTunnels.add(upstreamSock)
      const teardown = (): void => {
        openUpstreamTunnels.delete(upstreamSock)
        if (!clientSock.destroyed) clientSock.destroy()
        if (!upstreamSock.destroyed) upstreamSock.destroy()
      }
      clientSock.once('close', teardown)
      clientSock.on('error', teardown)
      upstreamSock.once('close', teardown)
      upstreamSock.on('error', teardown)
    })
    await new Promise<void>((resolveListen) => {
      proxyServer.listen(proxyPort, '127.0.0.1', () => { resolveListen() })
    })
    cleanupTasks.push(() => new Promise<void>((resolveClose) => {
      for (const sock of [...openProxySockets, ...openUpstreamTunnels]) sock.destroy()
      proxyServer.close(() => { resolveClose() })
    }))

    const waitUntilAllSocketsClosed = async (): Promise<void> => {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && (openProxySockets.size > 0 || openUpstreamTunnels.size > 0)) {
        await new Promise(resolveSleep => setTimeout(resolveSleep, 25))
      }
      expect(openProxySockets.size).toBe(0)
      expect(openUpstreamTunnels.size).toBe(0)
    }

    const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`
    const previousDefaultCas = getCACertificates('default')
    setDefaultCACertificates([...previousDefaultCas, certPem])
    try {
      // 1. HTTPS CONNECT redirect (302 -> 200) closes both tunnel sockets immediately after body completion.
      const redirected = await fetchViaHttpProxy(`https://localhost:${String(httpsPort)}/redirect`, proxyUrl)
      expect(redirected.status).toBe(200)
      expect(await redirected.json()).toEqual({ tunneled: true })
      expect(connectCount).toBe(2)
      expect(seenConnectionHeaders).toEqual(['close', 'close'])
      await waitUntilAllSocketsClosed()

      // 2. HTTPS CONNECT HEAD request closes its tunnel socket immediately.
      const headRes = await fetchViaHttpProxy(`https://localhost:${String(httpsPort)}/payload`, proxyUrl, { method: 'HEAD' })
      expect(headRes.status).toBe(200)
      await waitUntilAllSocketsClosed()

      // 3. Non-OK manifest fetch cancels the response body and releases the proxy tunnel socket immediately.
      const proxiedFetch = createProxyAwareFetch({
        configProxy: proxyUrl,
        env: {},
        osProxy: {},
      })
      await expect(
        fetchReleaseManifestWithSource({
          repo: 'dqrcsc/deepseek-harness',
          fallbackMirrors: [`https://localhost:${String(httpsPort)}`],
          includeGitHubFallback: false,
          fetchImpl: proxiedFetch,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow(/Failed to fetch release manifest \(404/u)
      await waitUntilAllSocketsClosed()

      // 4. Plain HTTP proxy request also disables keep-alive pooling and closes its client socket promptly.
      const plainRes = await fetchViaHttpProxy('http://example.test/hello', proxyUrl)
      expect(plainRes.status).toBe(200)
      expect(await plainRes.json()).toEqual({ plainUrl: 'http://example.test/hello' })
      await waitUntilAllSocketsClosed()
    } finally {
      setDefaultCACertificates(previousDefaultCas)
    }
  })
})
