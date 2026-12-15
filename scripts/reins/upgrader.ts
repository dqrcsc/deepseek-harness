/**
 * GitHub Releases manifest lookup, archive SHA-256 verification, dual-slot extraction,
 * atomic upgrade, automatic health-check rollback, and slot pruning.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createProxyAwareFetch } from './proxy.ts'
import {
  compareVersions,
  isFallbackMirrorDisabled,
  isJsonRecord,
  normalizeVersionTag,
  parseLatestReleaseManifest,
  parseReleaseManifest,
  readCurrentVersion,
  resolveHostReleaseTarget,
  resolveReleaseSlotPaths,
  sha256File,
  writeCurrentVersion,
  type LatestReleaseManifest,
  type ReinsConfig,
  type ReinsPaths,
  type ReleaseManifest,
  type ReleaseSlotPaths,
  type ReleaseTarget,
} from './shared.ts'

/** Default health-check timeout before an upgrade automatically rolls back (30 seconds). */
export const DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS = 30_000

/** Default timeout for primary manifest fetch when a fallback mirror is available (8 seconds). */
export const DEFAULT_PRIMARY_MANIFEST_TIMEOUT_MS = 8_000

/** Default timeout for single-source or final-candidate manifest fetch (20 seconds). */
export const DEFAULT_MANIFEST_TIMEOUT_MS = 20_000

/** Default connection/header timeout for archive downloads when a fallback mirror is available (15 seconds). */
export const DEFAULT_ARCHIVE_CONNECT_TIMEOUT_MS = 15_000

/** Default per-chunk stall timeout during archive download (60 seconds). */
export const DEFAULT_ARCHIVE_STALL_TIMEOUT_MS = 60_000

/** Maximum total wall-clock duration allowed for a single archive download (30 minutes). */
export const DEFAULT_ARCHIVE_TOTAL_TIMEOUT_MS = 1_800_000

/** Minimal fetch function signature accepted by network helpers for deterministic testing. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** One ordered release source candidate evaluated during update checks and archive downloads. */
export interface ReleaseSourceCandidate {
  /** Human-readable source label (such as `GitHub` or a mirror URL). */
  readonly label: string
  /** True when this candidate represents a fallback mirror rather than the primary source. */
  readonly isFallback: boolean
  /** Build the concrete HTTP(S) URL for one release asset path. */
  readonly buildUrl: (releaseAssetPath: string) => string
}

/** Diagnostic event emitted when a release fetch fails over to the next candidate source. */
export interface FallbackAttemptEvent {
  /** Stage that triggered failover (`manifest` or `archive`). */
  readonly stage: 'manifest' | 'archive'
  /** Label of the source that failed. */
  readonly failedSource: string
  /** Label of the next candidate source being attempted. */
  readonly nextSource: string
  /** Concise error description from the failed attempt. */
  readonly reason: string
}

/**
 * Construct a GitHub Release download URL with optional mirror acceleration.
 * @param repo - GitHub `owner/repo` slug.
 * @param releaseAssetPath - Path below the repository root (for example `releases/latest/download/latest.json`).
 * @param mirror - Optional mirror URL prefix, `{url}` template, or `{path}` template.
 * @returns Complete HTTP(S) URL string.
 */
export function buildReleaseAssetUrl(
  repo: string,
  releaseAssetPath: string,
  mirror?: string,
): string {
  const cleanAssetPath = releaseAssetPath.replace(/^\/+/u, '')
  const canonicalUrl = `https://github.com/${repo}/${cleanAssetPath}`
  const trimmedMirror = mirror?.trim().replace(/\/+$/u, '')
  if (trimmedMirror === undefined || trimmedMirror === '') return canonicalUrl
  if (trimmedMirror.includes('{url}')) return trimmedMirror.replaceAll('{url}', canonicalUrl)
  if (trimmedMirror.includes('{path}')) return trimmedMirror.replaceAll('{path}', cleanAssetPath)
  if (trimmedMirror.endsWith(`/${repo}`)) return `${trimmedMirror}/${cleanAssetPath}`
  return `${trimmedMirror}/${canonicalUrl}`
}

/**
 * Construct a fallback release mirror download URL.
 * Plain base URLs (such as `http://host:18080/reins`) map directly to `<base>/<releaseAssetPath>`;
 * `{url}` and `{path}` templates are also supported.
 * @param repo - GitHub `owner/repo` slug.
 * @param releaseAssetPath - Path below the release root (for example `releases/latest/download/latest.json`).
 * @param fallbackMirror - Static fallback mirror base URL or template.
 * @returns Complete HTTP(S) URL string.
 */
export function buildFallbackReleaseAssetUrl(
  repo: string,
  releaseAssetPath: string,
  fallbackMirror: string,
): string {
  const cleanAssetPath = releaseAssetPath.replace(/^\/+/u, '')
  const canonicalUrl = `https://github.com/${repo}/${cleanAssetPath}`
  const trimmedMirror = fallbackMirror.trim().replace(/\/+$/u, '')
  if (trimmedMirror.includes('{url}')) return trimmedMirror.replaceAll('{url}', canonicalUrl)
  if (trimmedMirror.includes('{path}')) return trimmedMirror.replaceAll('{path}', cleanAssetPath)
  return `${trimmedMirror}/${cleanAssetPath}`
}

/**
 * Resolve the effective fallback mirror URL from CLI/env override, persisted config, and slot-built-in default.
 * Returning `undefined` means no fallback mirror is active (including when explicitly set to `off` or `none`).
 * @param sources - Precedence-ordered fallback mirror settings.
 * @returns Normalized fallback mirror URL, or `undefined` when absent or disabled.
 */
export function resolveEffectiveFallbackMirror(sources: {
  readonly override?: string | undefined
  readonly configFallback?: string | undefined
  readonly builtInFallback?: string | undefined
}): string | undefined {
  for (const candidate of [sources.override, sources.configFallback, sources.builtInFallback]) {
    const trimmed = candidate?.trim()
    if (trimmed === undefined || trimmed === '') continue
    if (isFallbackMirrorDisabled(trimmed)) return undefined
    return trimmed.replace(/\/+$/u, '')
  }
  return undefined
}

/**
 * Build the deduplicated ordered list of release source candidates.
 *
 * Precedence:
 * - When an explicit primary `mirror` is provided: `[mirror, ...staticMirrors, GitHub]`.
 * - Otherwise when static mirrors (such as the Tencent Cloud CVM mirror) are configured:
 *   `[...staticMirrors, GitHub]`, so domestic users check and download from the CVM mirror first
 *   and automatically fail over to GitHub Releases.
 * - Otherwise: `[GitHub]`.
 *
 * @param repo - GitHub `owner/repo` slug.
 * @param mirror - Optional explicit primary mirror prefix or template.
 * @param fallbackMirrors - Optional ordered static release mirror URLs (CVM mirror).
 * @param includeGitHubFallback - Append canonical GitHub Releases as the final fallback candidate (default `true`).
 * @returns Ordered non-empty candidate list.
 */
export function resolveReleaseSources(
  repo: string,
  mirror?: string,
  fallbackMirrors?: readonly string[],
  includeGitHubFallback = true,
): readonly ReleaseSourceCandidate[] {
  const trimmedPrimary = mirror?.trim().replace(/\/+$/u, '')
  const probePath = 'releases/latest/download/latest.json'
  const rawCandidates: Array<{
    readonly label: string
    readonly buildUrl: (assetPath: string) => string
  }> = []

  if (trimmedPrimary !== undefined && trimmedPrimary !== '') {
    rawCandidates.push({
      label: trimmedPrimary,
      buildUrl: (assetPath: string) => buildReleaseAssetUrl(repo, assetPath, trimmedPrimary),
    })
  }

  for (const rawStatic of fallbackMirrors ?? []) {
    const trimmed = rawStatic.trim().replace(/\/+$/u, '')
    if (trimmed === '' || isFallbackMirrorDisabled(trimmed)) continue
    rawCandidates.push({
      label: trimmed,
      buildUrl: (assetPath: string) => buildFallbackReleaseAssetUrl(repo, assetPath, trimmed),
    })
  }

  if (includeGitHubFallback || rawCandidates.length === 0) {
    rawCandidates.push({
      label: 'GitHub',
      buildUrl: (assetPath: string) => buildReleaseAssetUrl(repo, assetPath, undefined),
    })
  }

  const candidates: ReleaseSourceCandidate[] = []
  const seenUrls = new Set<string>()
  for (const entry of rawCandidates) {
    const probeUrl = entry.buildUrl(probePath)
    if (seenUrls.has(probeUrl)) continue
    seenUrls.add(probeUrl)
    candidates.push({
      label: entry.label,
      isFallback: candidates.length > 0,
      buildUrl: entry.buildUrl,
    })
  }

  return candidates
}

/** Options for fetching `latest.json` from GitHub Releases or configured mirrors. */
export interface FetchReleaseManifestOptions {
  /** GitHub `owner/repo` slug. */
  readonly repo: string
  /** Optional primary mirror URL prefix. */
  readonly mirror?: string | undefined
  /** Optional ordered fallback mirror URLs tried when the primary source fails. */
  readonly fallbackMirrors?: readonly string[] | undefined
  /** Whether to append canonical GitHub Releases as final fallback when explicit mirrors are given (default `true`). */
  readonly includeGitHubFallback?: boolean | undefined
  /** Optional target version (`v1.2.0` or `reins-v1.2.0`); omit to query `releases/latest`. */
  readonly version?: string | undefined
  /** Optional uniform request timeout in milliseconds for every candidate. */
  readonly timeoutMs?: number | undefined
  /** Optional shorter timeout in milliseconds for non-final candidates when `timeoutMs` is omitted. */
  readonly primaryTimeoutMs?: number | undefined
  /** Optional fetch implementation override for unit tests. */
  readonly fetchImpl?: FetchLike | undefined
  /** Optional diagnostic callback invoked whenever a source fails over to the next candidate. */
  readonly onFallback?: ((event: FallbackAttemptEvent) => void) | undefined
}

/** Manifest payload paired with the source candidate that served it. */
export interface FetchReleaseManifestResult {
  /** Validated `latest.json` payload. */
  readonly manifest: LatestReleaseManifest
  /** Source candidate that returned the valid manifest. */
  readonly source: ReleaseSourceCandidate
  /** Concrete URL that succeeded. */
  readonly url: string
}

/**
 * Fetch and validate `latest.json` across the primary source and any fallback mirrors, returning the winning source.
 * @param options - Repository, primary/fallback mirrors, optional pinned version, and fetch implementation.
 * @returns Validated manifest together with the source candidate that served it.
 */
export async function fetchReleaseManifestWithSource(
  options: FetchReleaseManifestOptions,
): Promise<FetchReleaseManifestResult> {
  const fetchFn: FetchLike = options.fetchImpl ?? fetch
  const assetPath = options.version !== undefined && options.version.trim() !== ''
    ? `releases/download/reins-${normalizeVersionTag(options.version)}/latest.json`
    : 'releases/latest/download/latest.json'
  const sources = resolveReleaseSources(
    options.repo,
    options.mirror,
    options.fallbackMirrors,
    options.includeGitHubFallback ?? true,
  )
  const errors: Array<{ readonly label: string; readonly error: Error }> = []

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i]
    if (source === undefined) continue
    const hasNext = i < sources.length - 1
    const timeoutMs = options.timeoutMs
      ?? (hasNext ? (options.primaryTimeoutMs ?? DEFAULT_PRIMARY_MANIFEST_TIMEOUT_MS) : DEFAULT_MANIFEST_TIMEOUT_MS)
    const url = source.buildUrl(assetPath)
    try {
      const response = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        await response.body?.cancel().catch((cancelError: unknown) => {
          // Best-effort cancellation releases underlying HTTP/proxy sockets on non-OK manifest responses.
          void cancelError
        })
        throw new Error(`Failed to fetch release manifest (${String(response.status)} ${response.statusText}): ${url}`)
      }
      const rawJson: unknown = await response.json()
      return {
        manifest: parseLatestReleaseManifest(rawJson),
        source,
        url,
      }
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught))
      errors.push({ label: source.label, error })
      const nextSource = sources[i + 1]
      if (nextSource !== undefined) {
        options.onFallback?.({
          stage: 'manifest',
          failedSource: source.label,
          nextSource: nextSource.label,
          reason: error.message,
        })
      }
    }
  }

  if (errors.length === 1 && errors[0] !== undefined) {
    throw errors[0].error
  }
  const summary = errors.map(entry => `${entry.label}: ${entry.error.message}`).join('; ')
  throw new Error(`Failed to fetch release manifest from all configured sources (${summary})`)
}

/**
 * Fetch and validate `latest.json` for either the latest release or a specific `reins-v*` tag.
 * @param options - Repository, optional primary/fallback mirrors, optional pinned version, and fetch implementation.
 * @returns Validated `LatestReleaseManifest`.
 */
export async function fetchReleaseManifest(options: FetchReleaseManifestOptions): Promise<LatestReleaseManifest> {
  const result = await fetchReleaseManifestWithSource(options)
  return result.manifest
}

/**
 * Read `<slot>/release.json` if present and valid.
 * @param slot - Resolved slot paths.
 * @returns Validated `ReleaseManifest`, or `undefined` when missing or unreadable.
 */
export function readSlotReleaseManifest(slot: ReleaseSlotPaths): ReleaseManifest | undefined {
  if (!existsSync(slot.releaseManifestFile)) return undefined
  try {
    return parseReleaseManifest(JSON.parse(readFileSync(slot.releaseManifestFile, 'utf8')))
  } catch (error) {
    // Partially unpacked or corrupted slot directories return undefined so callers reject or skip them.
    void error
    return undefined
  }
}

/**
 * Verify that an unpacked release slot contains every required runtime file and a valid `release.json`.
 * @param slot - Slot paths to inspect.
 * @returns Parsed `ReleaseManifest` from `<slot>/release.json`.
 */
export function validateExtractedSlot(slot: ReleaseSlotPaths): ReleaseManifest {
  const requiredFiles: ReadonlyArray< readonly [label: string, path: string] > = [
    ['release.json', slot.releaseManifestFile],
    ['Node runtime', slot.nodeExecutable],
    ['DSH CLI entry', slot.dshBinScript],
    ['Reins CLI bundle', slot.cliScript],
    ['Reins supervisor bundle', slot.supervisorScript],
  ]
  for (const [label, filePath] of requiredFiles) {
    if (!existsSync(filePath)) {
      throw new Error(`Incomplete release archive: missing ${label} at ${filePath}`)
    }
  }
  return parseReleaseManifest(JSON.parse(readFileSync(slot.releaseManifestFile, 'utf8')))
}

const TRANSIENT_FS_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])

/**
 * Check whether a filesystem error code matches a transient Windows antivirus or indexer directory lock.
 * @param error - Caught error value.
 * @returns True when retrying the filesystem operation after a brief delay is safe.
 */
export function isTransientFsLockError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' && TRANSIENT_FS_LOCK_CODES.has(code)
}

function sleepSyncMs(delayMs: number): void {
  const signalBuffer = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(signalBuffer, 0, 0, delayMs)
}

/**
 * Replace `destinationDir` with `sourceDir` while retrying transient `EPERM`/`EBUSY`/`EACCES` locks
 * commonly held briefly by Windows Defender or search indexers after archive extraction.
 * @param sourceDir - Newly extracted directory to move into place.
 * @param destinationDir - Final target directory path.
 * @param options - Optional retry budget and custom rename/remove hooks for deterministic tests.
 */
export function replaceDirectoryWithRetrySync(
  sourceDir: string,
  destinationDir: string,
  options: {
    readonly maxAttempts?: number
    readonly baseDelayMs?: number
    readonly removeImpl?: (target: string) => void
    readonly renameImpl?: (from: string, to: string) => void
    readonly sleepImpl?: (ms: number) => void
  } = {},
): void {
  const maxAttempts = options.maxAttempts ?? 5
  const baseDelayMs = options.baseDelayMs ?? 150
  const removeImpl = options.removeImpl ?? ((target: string) => { rmSync(target, { recursive: true, force: true }) })
  const renameImpl = options.renameImpl ?? ((from: string, to: string) => { renameSync(from, to) })
  const sleepImpl = options.sleepImpl ?? sleepSyncMs

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      removeImpl(destinationDir)
      renameImpl(sourceDir, destinationDir)
      return
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientFsLockError(error)) {
        throw error
      }
      sleepImpl(baseDelayMs * attempt)
    }
  }
}

async function replaceDirectoryWithRetry(
  sourceDir: string,
  destinationDir: string,
  maxAttempts = 5,
  baseDelayMs = 200,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rmSync(destinationDir, { recursive: true, force: true })
      renameSync(sourceDir, destinationDir)
      return
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientFsLockError(error)) {
        throw error
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, baseDelayMs * attempt))
    }
  }
}

/**
 * Extract a `.tar.gz` or `.zip` release archive into `destinationDir` and strip macOS quarantine attributes.
 * @param archivePath - Local verified archive path.
 * @param destinationDir - Target slot directory.
 * @param platform - Active OS platform.
 */
export function extractReleaseArchive(
  archivePath: string,
  destinationDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const parentDir = join(destinationDir, '..')
  mkdirSync(parentDir, { recursive: true })
  const tempExtractDir = join(parentDir, `.extract-${randomUUID()}`)
  mkdirSync(tempExtractDir, { recursive: true })

  try {
    if (archivePath.toLowerCase().endsWith('.zip')) {
      const tarRes = spawnSync('tar', ['-xf', archivePath, '-C', tempExtractDir], {
        windowsHide: true,
        encoding: 'utf8',
      })
      if (tarRes.status !== 0) {
        if (platform !== 'win32') {
          throw new Error(`Failed to extract zip archive ${archivePath}: ${tarRes.stderr || 'tar exited non-zero'}`)
        }
        const psScript = `Expand-Archive -LiteralPath ${JSON.stringify(archivePath)} -DestinationPath ${JSON.stringify(tempExtractDir)} -Force`
        const psRes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          windowsHide: true,
          encoding: 'utf8',
        })
        if (psRes.status !== 0) {
          throw new Error(`Failed to extract zip archive ${archivePath}: ${psRes.stderr || 'Expand-Archive failed'}`)
        }
      }
    } else {
      const tarRes = spawnSync('tar', ['-xzf', archivePath, '-C', tempExtractDir], {
        windowsHide: true,
        encoding: 'utf8',
      })
      if (tarRes.status !== 0) {
        throw new Error(`Failed to extract tar.gz archive ${archivePath}: ${tarRes.stderr || 'tar exited non-zero'}`)
      }
    }

    let payloadRoot = tempExtractDir
    if (!existsSync(join(tempExtractDir, 'release.json'))) {
      const entries = readdirSync(tempExtractDir, { withFileTypes: true })
      const singleDir = entries.length === 1 && entries[0]?.isDirectory() === true
        ? join(tempExtractDir, entries[0].name)
        : undefined
      if (singleDir !== undefined && existsSync(join(singleDir, 'release.json'))) {
        payloadRoot = singleDir
      }
    }

    if (platform === 'darwin') {
      spawnSync('xattr', ['-dr', 'com.apple.quarantine', payloadRoot], { stdio: 'ignore' })
    }
    if (platform !== 'win32') {
      const nodeBin = join(payloadRoot, 'node', 'bin', 'node')
      if (existsSync(nodeBin)) chmodSync(nodeBin, 0o755)
    }

    replaceDirectoryWithRetrySync(payloadRoot, destinationDir)
  } finally {
    rmSync(tempExtractDir, { recursive: true, force: true })
  }
}

/**
 * List valid unpacked release slot versions under `releases/`, sorted newest SemVer first.
 * @param releasesDir - `<root>/releases` directory.
 * @param platform - Target OS platform selecting `node` vs `node.exe`.
 * @returns Validated slot version strings (`vX.Y.Z`).
 */
export function listInstalledVersions(
  releasesDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!existsSync(releasesDir)) return []
  const versions: string[] = []
  for (const entry of readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    let normalized: string
    try {
      normalized = normalizeVersionTag(entry.name)
    } catch (error) {
      // Non-version directories inside releases/ are ignored during slot enumeration.
      void error
      continue
    }
    if (normalized !== entry.name) continue
    const slot = resolveReleaseSlotPaths(releasesDir, normalized, platform)
    if (existsSync(slot.nodeExecutable) && existsSync(slot.cliScript)) {
      versions.push(normalized)
    }
  }
  versions.sort((left, right) => compareVersions(right, left))
  return versions
}

/**
 * Select the local fallback slot for `reins rollback` (most recently modified valid slot distinct from `current`).
 * @param paths - Resolved installation paths.
 * @param platform - Active OS platform.
 * @returns Fallback version string, or `undefined` when no alternate slot exists.
 */
export function resolveRollbackTarget(
  paths: ReinsPaths,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const current = readCurrentVersion(paths.currentFile)
  const candidates = listInstalledVersions(paths.releasesDir, platform).filter(ver => ver !== current)
  if (candidates.length === 0) return undefined
  candidates.sort((left, right) => {
    const leftMtime = statSync(join(paths.releasesDir, left)).mtimeMs
    const rightMtime = statSync(join(paths.releasesDir, right)).mtimeMs
    if (leftMtime !== rightMtime) return rightMtime - leftMtime
    return compareVersions(right, left)
  })
  return candidates[0]
}

/**
 * Prune obsolete slot directories under `releases/`, retaining only `keepVersions` (with bounded retries for Windows handle release).
 * @param paths - Resolved installation paths.
 * @param keepVersions - Set of slot directory names to preserve.
 * @returns Removed directory names.
 */
export async function pruneReleaseSlots(
  paths: ReinsPaths,
  keepVersions: ReadonlySet<string>,
): Promise<string[]> {
  if (!existsSync(paths.releasesDir)) return []
  const removed: string[] = []
  for (const entry of readdirSync(paths.releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || keepVersions.has(entry.name)) continue
    const fullPath = join(paths.releasesDir, entry.name)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        rmSync(fullPath, { recursive: true, force: true })
        removed.push(entry.name)
        break
      } catch (error) {
        if (attempt === 3) {
          // Best-effort pruning never aborts a healthy upgrade if an antivirus scanner holds an old directory.
          void error
        } else {
          await new Promise(resolveSleep => setTimeout(resolveSleep, 200))
        }
      }
    }
  }
  return removed
}

/** Options controlling one `startAndVerify` daemon readiness check. */
export interface StartAndVerifyOptions {
  /** Reject startups where core Web host plugins or official `@deepseek-ai/dsh-*` imports failed (default `true`). */
  readonly verifyCoreStartup?: boolean | undefined
}

/** Daemon control callbacks injected by the CLI into upgrade and rollback transactions. */
export interface DaemonTransactionHooks {
  /** Return whether the background daemon is currently alive. */
  readonly isRunning: () => boolean
  /** Gracefully stop the background daemon and wait for process exit. */
  readonly stop: () => Promise<void>
  /** Start the background daemon from the current slot and await readiness. */
  readonly startAndVerify: (timeoutMs: number, options?: StartAndVerifyOptions) => Promise<void>
  /** Refresh `<root>/bin/` shims after switching slots. */
  readonly syncShims: () => void
}

/** Options controlling `performUpgrade`. */
export interface PerformUpgradeOptions {
  /** Resolved installation paths. */
  readonly paths: ReinsPaths
  /** Current host configuration. */
  readonly config: ReinsConfig
  /** Daemon lifecycle hooks. */
  readonly hooks: DaemonTransactionHooks
  /** Check for updates without downloading or modifying slots. */
  readonly checkOnly?: boolean | undefined
  /** Pin a specific release version (`v1.2.0` or `reins-v1.2.0`). */
  readonly requestedVersion?: string | undefined
  /** Reinstall even when the target version matches or predates `current`. */
  readonly force?: boolean | undefined
  /** Optional primary mirror override (for example `REINS_GITHUB_MIRROR`). */
  readonly mirrorOverride?: string | undefined
  /** Optional fallback mirror override (for example `REINS_FALLBACK_MIRROR` or `off`). */
  readonly fallbackMirrorOverride?: string | undefined
  /** Optional HTTP(S) proxy override (for example `REINS_PROXY` or `off`). */
  readonly proxyOverride?: string | undefined
  /** Activate the highest locally staged release slot offline without contacting remote release sources. */
  readonly applyStagedOnly?: boolean | undefined
  /** Optional platform-arch triple override for cross-platform unit tests. */
  readonly targetOverride?: ReleaseTarget | undefined
  /** Optional health-check timeout in milliseconds (defaults to 30,000 ms). */
  readonly healthTimeoutMs?: number | undefined
  /** Optional fetch implementation override for offline unit tests. */
  readonly fetchImpl?: FetchLike | undefined
  /** Optional platform override for shim/binary resolution in unit tests. */
  readonly platform?: NodeJS.Platform | undefined
  /** Optional diagnostic callback invoked whenever a source fails over to the next candidate. */
  readonly onFallback?: ((event: FallbackAttemptEvent) => void) | undefined
  /** Optional diagnostic callback invoked when remote checks fail and a verified local staged slot is activated offline. */
  readonly onOfflineStagedFallback?: ((event: { readonly targetVersion: string; readonly reason: string }) => void) | undefined
}

/** Outcome returned by `performUpgrade`. */
export interface UpgradeResult {
  /** Whether an update was applied, available (`--check`), or already current. */
  readonly outcome: 'upgraded' | 'up-to-date' | 'update-available'
  /** Previously active slot version, if any. */
  readonly previousVersion?: string | undefined
  /** Target slot version evaluated or installed. */
  readonly targetVersion: string
  /** Remote manifest used for the check or upgrade (omitted during offline staged activation). */
  readonly manifest?: LatestReleaseManifest | undefined
  /** Obsolete slot names pruned after a successful upgrade. */
  readonly prunedSlots: readonly string[]
  /** Label of the release source that served the upgrade or check. */
  readonly resolvedSource?: string | undefined
  /** True when a fallback mirror served the upgrade or check. */
  readonly usedFallback?: boolean | undefined
  /** True when activation used a pre-verified local staged slot offline (`--staged` or remote-failure fallback). */
  readonly usedOfflineStaged?: boolean | undefined
}

interface PartialArchiveMetadata {
  readonly expectedSha256: string
  readonly expectedBytes?: number | undefined
}

function partialMetaPath(archiveFile: string): string {
  return `${archiveFile}.meta.json`
}

function removePartialArchive(archiveFile: string): void {
  rmSync(archiveFile, { force: true })
  rmSync(partialMetaPath(archiveFile), { force: true })
}

function readPartialArchiveMetadata(archiveFile: string): PartialArchiveMetadata | undefined {
  const metaFile = partialMetaPath(archiveFile)
  if (!existsSync(metaFile)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(metaFile, 'utf8'))
    if (!isJsonRecord(parsed) || typeof parsed.expectedSha256 !== 'string') return undefined
    const expectedBytes = typeof parsed.expectedBytes === 'number' && Number.isFinite(parsed.expectedBytes) && parsed.expectedBytes > 0
      ? parsed.expectedBytes
      : undefined
    return {
      expectedSha256: parsed.expectedSha256.toLowerCase(),
      ...(expectedBytes !== undefined ? { expectedBytes } : {}),
    }
  } catch (error) {
    // Corrupt or mid-write partial metadata falls back to clean download.
    void error
    return undefined
  }
}

function writePartialArchiveMetadata(archiveFile: string, expectedSha256: string, expectedBytes?: number): void {
  const payload: PartialArchiveMetadata = {
    expectedSha256: expectedSha256.toLowerCase(),
    ...(expectedBytes !== undefined && expectedBytes > 0 ? { expectedBytes } : {}),
  }
  writeFileSync(partialMetaPath(archiveFile), `${JSON.stringify(payload)}\n`, 'utf8')
}

function parseContentRangeHeader(headerValue: string | null): {
  readonly start: number
  readonly end: number
  readonly total?: number | undefined
} | undefined {
  if (headerValue === null) return undefined
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/iu.exec(headerValue.trim())
  if (match === null) return undefined
  const start = Number.parseInt(match[1] ?? '', 10)
  const end = Number.parseInt(match[2] ?? '', 10)
  const totalRaw = match[3] ?? '*'
  const total = totalRaw === '*' ? undefined : Number.parseInt(totalRaw, 10)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined
  if (total !== undefined && (!Number.isFinite(total) || total <= end)) return undefined
  return { start, end, ...(total !== undefined ? { total } : {}) }
}

function pruneObsoletePartialArchives(releasesDir: string, keepVersions: ReadonlySet<string>): void {
  if (!existsSync(releasesDir)) return
  for (const entry of readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith('.partial-')) continue
    const matchesKept = [...keepVersions].some(ver => entry.name.startsWith(`.partial-${ver}--`))
    if (matchesKept) continue
    rmSync(join(releasesDir, entry.name), { force: true })
  }
}

async function downloadVerifiedArchive(
  url: string,
  expectedSha256: string,
  destinationFile: string,
  fetchFn: FetchLike,
  timeouts: {
    readonly connectTimeoutMs: number
    readonly stallTimeoutMs: number
    readonly totalTimeoutMs: number
  },
  progress?: {
    readonly expectedBytes?: number | undefined
    readonly onProgress?: ((percent: number, downloadedBytes: number, totalBytes: number) => void) | undefined
    readonly onVerifying?: (() => void) | undefined
  },
): Promise<void> {
  const normalizedExpectedSha = expectedSha256.toLowerCase()
  const expectedBytes = progress?.expectedBytes
  mkdirSync(join(destinationFile, '..'), { recursive: true })

  // Inspect any existing partial archive matching this exact SHA-256 so interrupted downloads resume cleanly.
  let resumeOffset = 0
  if (existsSync(destinationFile)) {
    const existingMeta = readPartialArchiveMetadata(destinationFile)
    const existingSize = statSync(destinationFile).size
    if (existingMeta?.expectedSha256 === normalizedExpectedSha && existingSize > 0) {
      if (expectedBytes !== undefined && expectedBytes > 0 && existingSize === expectedBytes) {
        progress?.onVerifying?.()
        const existingSha = await sha256File(destinationFile)
        if (existingSha.toLowerCase() === normalizedExpectedSha) {
          return
        }
        removePartialArchive(destinationFile)
      } else if (expectedBytes === undefined || existingSize < expectedBytes) {
        resumeOffset = existingSize
      } else {
        removePartialArchive(destinationFile)
      }
    } else {
      removePartialArchive(destinationFile)
    }
  }

  for (let rangeAttempt = 0; rangeAttempt < 2; rangeAttempt += 1) {
    const controller = new AbortController()
    let connectTimer: ReturnType<typeof setTimeout> | undefined
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let totalTimer: ReturnType<typeof setTimeout> | undefined

    const armStallTimer = (): void => {
      if (stallTimer !== undefined) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        controller.abort(new Error(`Download stalled for ${String(timeouts.stallTimeoutMs)}ms: ${url}`))
      }, timeouts.stallTimeoutMs)
    }

    try {
      connectTimer = setTimeout(() => {
        controller.abort(new Error(`Connection timed out after ${String(timeouts.connectTimeoutMs)}ms: ${url}`))
      }, timeouts.connectTimeoutMs)
      totalTimer = setTimeout(() => {
        controller.abort(new Error(`Download exceeded ${String(timeouts.totalTimeoutMs)}ms: ${url}`))
      }, timeouts.totalTimeoutMs)

      const requestHeaders: Record<string, string> = resumeOffset > 0
        ? { Range: `bytes=${String(resumeOffset)}-` }
        : {}
      const response = await fetchFn(url, {
        signal: controller.signal,
        ...(resumeOffset > 0 ? { headers: requestHeaders } : {}),
      })
      clearTimeout(connectTimer)
      connectTimer = undefined

      if (response.status === 416 && resumeOffset > 0 && rangeAttempt === 0) {
        await response.body?.cancel().catch((cancelError: unknown) => {
          // Best-effort cancellation before resetting an invalid partial range.
          void cancelError
        })
        removePartialArchive(destinationFile)
        resumeOffset = 0
        continue
      }

      if (!response.ok) {
        await response.body?.cancel().catch((cancelError: unknown) => {
          // Best-effort cancellation releases underlying HTTP/proxy sockets on non-OK archive responses.
          void cancelError
        })
        throw new Error(`Failed to download release archive (${String(response.status)} ${response.statusText}): ${url}`)
      }

      let appendMode = false
      let totalBytes = expectedBytes ?? 0
      if (resumeOffset > 0 && response.status === 206) {
        const rangeInfo = parseContentRangeHeader(response.headers.get('content-range'))
        if (rangeInfo !== undefined && rangeInfo.start === resumeOffset) {
          appendMode = true
          if (rangeInfo.total !== undefined) {
            totalBytes = rangeInfo.total
          } else {
            const headerLen = Number.parseInt(response.headers.get('content-length') ?? '', 10)
            if (Number.isFinite(headerLen) && headerLen > 0) {
              totalBytes = resumeOffset + headerLen
            }
          }
        } else {
          // Server sent an unexpected 206 range offset; reset and retry cleanly from byte 0.
          await response.body?.cancel().catch((cancelError: unknown) => {
            // Best-effort cancellation before resetting mismatched 206 stream.
            void cancelError
          })
          removePartialArchive(destinationFile)
          resumeOffset = 0
          if (rangeAttempt === 0) continue
          throw new Error(`Invalid Content-Range response for ${url}`)
        }
      } else {
        // Server returned 200 OK (no range support) or this is a fresh download.
        resumeOffset = 0
        const headerLength = Number.parseInt(response.headers.get('content-length') ?? '', 10)
        if (Number.isFinite(headerLength) && headerLength > 0) {
          totalBytes = headerLength
        }
      }

      let downloadedBytes = appendMode ? resumeOffset : 0
      let lastReportedPercent = -1
      const reportProgress = (): void => {
        if (progress?.onProgress === undefined || totalBytes <= 0) return
        const percent = Math.max(0, Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)))
        if (percent !== lastReportedPercent) {
          lastReportedPercent = percent
          progress.onProgress(percent, downloadedBytes, totalBytes)
        }
      }

      writePartialArchiveMetadata(destinationFile, normalizedExpectedSha, totalBytes > 0 ? totalBytes : expectedBytes)
      if (appendMode) {
        reportProgress()
      }

      if (response.body !== null) {
        const writer = createWriteStream(destinationFile, { flags: appendMode ? 'a' : 'w' })
        const streamState: { error: Error | undefined } = { error: undefined }
        writer.on('error', (err) => {
          streamState.error = err
        })
        const checkWriterError = (): void => {
          if (streamState.error !== undefined) throw streamState.error
        }
        const reader = response.body.getReader()
        try {
          armStallTimer()
          for (;;) {
            checkWriterError()
            const chunk = await reader.read()
            if (chunk.done) break
            armStallTimer()
            if (chunk.value.byteLength > 0) {
              downloadedBytes += chunk.value.byteLength
              reportProgress()
              if (!writer.write(chunk.value)) {
                await once(writer, 'drain')
              }
            }
          }
          checkWriterError()
          writer.end()
          await once(writer, 'finish')
        } catch (streamError) {
          writer.end()
          await once(writer, 'close').catch((closeError: unknown) => {
            // Best-effort wait so Windows releases file handles on partial archives before retry.
            void closeError
          })
          await reader.cancel().catch((cancelError: unknown) => {
            // Best-effort cancellation of an interrupted response body stream.
            void cancelError
          })
          throw streamError
        }
      } else {
        armStallTimer()
        const bytes = Buffer.from(await response.arrayBuffer())
        downloadedBytes = bytes.byteLength
        reportProgress()
        writeFileSync(destinationFile, bytes)
      }

      progress?.onVerifying?.()
      const actualSha256 = await sha256File(destinationFile)
      if (actualSha256.toLowerCase() !== normalizedExpectedSha) {
        removePartialArchive(destinationFile)
        throw new Error(
          `SHA-256 checksum mismatch for ${url}: expected ${normalizedExpectedSha}, got ${actualSha256}`,
        )
      }
      return
    } finally {
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      if (stallTimer !== undefined) clearTimeout(stallTimer)
      if (totalTimer !== undefined) clearTimeout(totalTimer)
    }
  }
}

async function downloadVerifiedArchiveFromSources(
  sources: readonly ReleaseSourceCandidate[],
  assetPath: string,
  expectedSha256: string,
  destinationFile: string,
  fetchFn: FetchLike,
  onFallback?: (event: FallbackAttemptEvent) => void,
  progress?: {
    readonly expectedBytes?: number | undefined
    readonly onProgress?: ((percent: number, downloadedBytes: number, totalBytes: number) => void) | undefined
    readonly onVerifying?: (() => void) | undefined
  },
): Promise<ReleaseSourceCandidate> {
  const errors: Array<{ readonly label: string; readonly error: Error }> = []
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i]
    if (source === undefined) continue
    const hasNext = i < sources.length - 1
    const url = source.buildUrl(assetPath)
    try {
      await downloadVerifiedArchive(url, expectedSha256, destinationFile, fetchFn, {
        connectTimeoutMs: hasNext ? DEFAULT_ARCHIVE_CONNECT_TIMEOUT_MS : DEFAULT_ARCHIVE_CONNECT_TIMEOUT_MS * 2,
        stallTimeoutMs: DEFAULT_ARCHIVE_STALL_TIMEOUT_MS,
        totalTimeoutMs: DEFAULT_ARCHIVE_TOTAL_TIMEOUT_MS,
      }, progress)
      return source
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught))
      errors.push({ label: source.label, error })
      const nextSource = sources[i + 1]
      if (nextSource !== undefined) {
        onFallback?.({
          stage: 'archive',
          failedSource: source.label,
          nextSource: nextSource.label,
          reason: error.message,
        })
      }
    }
  }

  if (errors.length === 1 && errors[0] !== undefined) {
    throw errors[0].error
  }
  const summary = errors.map(entry => `${entry.label}: ${entry.error.message}`).join('; ')
  throw new Error(`Failed to download release archive from all configured sources (${summary})`)
}

/**
 * Check whether an unpacked release slot for `version` already exists on disk and passes integrity validation.
 * @param releasesDir - `<root>/releases` directory.
 * @param version - Target version directory name (such as `v1.1.0`).
 * @param platform - Target OS platform.
 * @returns True when the slot is completely unpacked and matches `version`.
 */
export function isStagedReleaseSlotReady(
  releasesDir: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const normalized = normalizeVersionTag(version)
    const slot = resolveReleaseSlotPaths(releasesDir, normalized, platform)
    const manifest = validateExtractedSlot(slot)
    return manifest.editionVersion === normalized
  } catch (error) {
    // Missing or partially extracted slots are treated as not ready.
    void error
    return false
  }
}

/**
 * Find the highest locally staged release slot strictly newer than `currentVersion` that passes integrity checks.
 * @param paths - Resolved Reins installation paths.
 * @param currentVersion - Currently active slot version, if any.
 * @param platform - Active OS platform.
 * @returns Highest verified upgradeable local slot version, or `undefined` when none exists.
 */
export function findReadyStagedUpgradeVersion(
  paths: ReinsPaths,
  currentVersion: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  for (const candidate of listInstalledVersions(paths.releasesDir, platform)) {
    if (currentVersion !== undefined && compareVersions(candidate, currentVersion) <= 0) {
      continue
    }
    if (isStagedReleaseSlotReady(paths.releasesDir, candidate, platform)) {
      return candidate
    }
  }
  return undefined
}

/** Options controlling silent background check + staging (`stageReleaseUpdate`). */
export interface StageReleaseUpdateOptions {
  /** Resolved installation paths. */
  readonly paths: ReinsPaths
  /** Current host configuration. */
  readonly config: ReinsConfig
  /** Optional primary mirror override. */
  readonly mirrorOverride?: string | undefined
  /** Optional static fallback mirror override (`off` disables built-in mirror). */
  readonly fallbackMirrorOverride?: string | undefined
  /** Optional HTTP(S) proxy override (`REINS_PROXY` or `off`). */
  readonly proxyOverride?: string | undefined
  /** Optional platform-arch triple override for unit tests. */
  readonly targetOverride?: ReleaseTarget | undefined
  /** Optional fetch implementation override for unit tests. */
  readonly fetchImpl?: FetchLike | undefined
  /** Optional OS platform override for unit tests. */
  readonly platform?: NodeJS.Platform | undefined
  /** Callback invoked when download starts or advances percentage. */
  readonly onProgress?: ((percent: number, targetVersion: string, sourceLabel: string) => void) | undefined
  /** Callback invoked once archive bytes are complete and SHA-256 verification + extraction begins. */
  readonly onVerifying?: ((targetVersion: string, sourceLabel: string) => void) | undefined
  /** Optional diagnostic callback invoked whenever a source fails over. */
  readonly onFallback?: ((event: FallbackAttemptEvent) => void) | undefined
}

/** Outcome returned by `stageReleaseUpdate`. */
export interface StageReleaseUpdateResult {
  /** Whether a newer release is now verified and staged on disk, or the active slot is already current. */
  readonly outcome: 'up-to-date' | 'ready'
  /** Active slot version at check time, if any. */
  readonly currentVersion?: string | undefined
  /** Latest evaluated version. */
  readonly targetVersion: string
  /** Remote release manifest. */
  readonly manifest: LatestReleaseManifest
  /** Source label that served the manifest/archive. */
  readonly resolvedSource: string
  /** True when failover occurred from the primary candidate source. */
  readonly usedFallback: boolean
  /** True when the target slot was already verified on disk and required no download. */
  readonly alreadyStaged: boolean
}

async function pruneSupersededStagedSlots(
  paths: ReinsPaths,
  currentVersion: string | undefined,
  targetVersion: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const keep = new Set<string>([targetVersion])
  if (currentVersion !== undefined) {
    keep.add(currentVersion)
    const rollbackCandidate = listInstalledVersions(paths.releasesDir, platform)
      .find(ver => compareVersions(ver, currentVersion) < 0)
    if (rollbackCandidate !== undefined) {
      keep.add(rollbackCandidate)
    }
  }
  await pruneReleaseSlots(paths, keep)
  pruneObsoletePartialArchives(paths.releasesDir, keep)
}

/**
 * Check for a newer Reins release and silently download, verify, and unpack it into its version slot
 * without modifying `current` or interrupting the running daemon.
 * @param options - Paths, config, mirror overrides, and progress callbacks.
 * @returns Structured staging outcome.
 */
export async function stageReleaseUpdate(options: StageReleaseUpdateOptions): Promise<StageReleaseUpdateResult> {
  const platform = options.platform ?? process.platform
  const mirror = options.mirrorOverride ?? options.config.mirror
  const fetchFn: FetchLike = options.fetchImpl ?? createProxyAwareFetch({
    configProxy: options.config.proxy,
    proxyOverride: options.proxyOverride,
    platform,
  })
  const currentVersion = readCurrentVersion(options.paths.currentFile)
  const activeSlotManifest = currentVersion !== undefined
    ? readSlotReleaseManifest(resolveReleaseSlotPaths(options.paths.releasesDir, currentVersion, platform))
    : undefined
  const effectiveFallback = resolveEffectiveFallbackMirror({
    override: options.fallbackMirrorOverride,
    configFallback: options.config.fallbackMirror,
    builtInFallback: activeSlotManifest?.fallbackMirror,
  })
  const fallbackMirrors = effectiveFallback !== undefined ? [effectiveFallback] : []

  const manifestResult = await fetchReleaseManifestWithSource({
    repo: options.config.repo,
    mirror,
    fallbackMirrors,
    fetchImpl: fetchFn,
    onFallback: options.onFallback,
  })
  const { manifest } = manifestResult
  const targetVersion = manifest.editionVersion

  if (currentVersion !== undefined && compareVersions(targetVersion, currentVersion) <= 0) {
    return {
      outcome: 'up-to-date',
      currentVersion,
      targetVersion,
      manifest,
      resolvedSource: manifestResult.source.label,
      usedFallback: manifestResult.source.isFallback,
      alreadyStaged: false,
    }
  }

  if (isStagedReleaseSlotReady(options.paths.releasesDir, targetVersion, platform)) {
    await pruneSupersededStagedSlots(options.paths, currentVersion, targetVersion, platform)
    return {
      outcome: 'ready',
      currentVersion,
      targetVersion,
      manifest,
      resolvedSource: manifestResult.source.label,
      usedFallback: manifestResult.source.isFallback,
      alreadyStaged: true,
    }
  }

  const target = options.targetOverride ?? resolveHostReleaseTarget(platform, process.arch)
  const asset = manifest.assets[target]
  if (asset === undefined) {
    throw new Error(`Release ${manifest.tag} does not publish an archive for target ${target}`)
  }

  const allSources = resolveReleaseSources(options.config.repo, mirror, fallbackMirrors)
  const preferredArchiveSources: ReleaseSourceCandidate[] = [
    manifestResult.source,
    ...allSources.filter(candidate => candidate.label !== manifestResult.source.label),
  ]

  mkdirSync(options.paths.releasesDir, { recursive: true })
  pruneObsoletePartialArchives(options.paths.releasesDir, new Set<string>([targetVersion]))
  const partialArchive = join(options.paths.releasesDir, `.partial-${targetVersion}--${asset.file}`)
  const stagingSlotName = `.staging-${targetVersion}-${randomUUID()}`
  const stagingSlotDir = join(options.paths.releasesDir, stagingSlotName)
  const finalSlot = resolveReleaseSlotPaths(options.paths.releasesDir, targetVersion, platform)

  let archiveSource: ReleaseSourceCandidate
  let archiveConsumed = false
  try {
    options.onProgress?.(0, targetVersion, manifestResult.source.label)
    archiveSource = await downloadVerifiedArchiveFromSources(
      preferredArchiveSources,
      `releases/download/${manifest.tag}/${asset.file}`,
      asset.sha256,
      partialArchive,
      fetchFn,
      options.onFallback,
      {
        expectedBytes: asset.bytes,
        onProgress: (percent) => {
          options.onProgress?.(percent, targetVersion, manifestResult.source.label)
        },
        onVerifying: () => {
          options.onVerifying?.(targetVersion, manifestResult.source.label)
        },
      },
    )
    extractReleaseArchive(partialArchive, stagingSlotDir, platform)
    validateExtractedSlot(resolveReleaseSlotPaths(options.paths.releasesDir, stagingSlotName, platform))
    await replaceDirectoryWithRetry(stagingSlotDir, finalSlot.slotDir)
    archiveConsumed = true
  } finally {
    if (archiveConsumed) {
      removePartialArchive(partialArchive)
    }
    rmSync(stagingSlotDir, { recursive: true, force: true })
  }

  await pruneSupersededStagedSlots(options.paths, currentVersion, targetVersion, platform)

  return {
    outcome: 'ready',
    currentVersion,
    targetVersion,
    manifest,
    resolvedSource: archiveSource.label,
    usedFallback: archiveSource.isFallback,
    alreadyStaged: false,
  }
}

/** Options for activating an already-verified staged release slot with automatic rollback. */
export interface ActivateStagedReleaseOptions {
  /** Resolved installation paths. */
  readonly paths: ReinsPaths
  /** Target version slot name to activate (must already be unpacked under `releases/`). */
  readonly targetVersion: string
  /** Optional explicit previous version to roll back to if health verification fails. */
  readonly previousVersion?: string | undefined
  /** Daemon lifecycle hooks. */
  readonly hooks: DaemonTransactionHooks
  /** Health verification timeout in milliseconds (defaults to 30,000 ms). */
  readonly healthTimeoutMs?: number | undefined
  /** Active OS platform override for tests. */
  readonly platform?: NodeJS.Platform | undefined
  /** Whether to restart the previous version on rollback even if `hooks.isRunning()` is currently false. */
  readonly restartOnRollback?: boolean | undefined
}

/** Outcome returned by `activateStagedRelease`. */
export interface ActivateStagedReleaseResult {
  /** Previous version pointer value before activation. */
  readonly previousVersion?: string | undefined
  /** Newly activated version slot. */
  readonly targetVersion: string
  /** Obsolete slot names pruned after healthy activation. */
  readonly prunedSlots: readonly string[]
}

/**
 * Activate a pre-staged, validated release slot, restart the daemon, verify health,
 * and automatically roll back to `previousVersion` if the new version fails health verification.
 * @param options - Paths, target/previous versions, and daemon hooks.
 * @returns Activation summary including pruned slots.
 */
export async function activateStagedRelease(
  options: ActivateStagedReleaseOptions,
): Promise<ActivateStagedReleaseResult> {
  const platform = options.platform ?? process.platform
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS
  const targetVersion = normalizeVersionTag(options.targetVersion)
  const previousVersion = options.previousVersion ?? readCurrentVersion(options.paths.currentFile)
  const targetSlot = resolveReleaseSlotPaths(options.paths.releasesDir, targetVersion, platform)
  validateExtractedSlot(targetSlot)

  const wasRunning = options.hooks.isRunning()
  if (wasRunning) {
    await options.hooks.stop()
  }

  writeCurrentVersion(options.paths.currentFile, targetVersion)
  options.hooks.syncShims()

  try {
    await options.hooks.startAndVerify(healthTimeoutMs)
  } catch (healthError) {
    await options.hooks.stop()
    if (previousVersion !== undefined && previousVersion !== targetVersion) {
      rmSync(targetSlot.slotDir, { recursive: true, force: true })
      const previousSlot = resolveReleaseSlotPaths(options.paths.releasesDir, previousVersion, platform)
      if (existsSync(previousSlot.nodeExecutable)) {
        writeCurrentVersion(options.paths.currentFile, previousVersion)
        options.hooks.syncShims()
        if (wasRunning || options.restartOnRollback === true) {
          await options.hooks.startAndVerify(healthTimeoutMs, { verifyCoreStartup: false })
        }
        const detail = healthError instanceof Error ? healthError.message : String(healthError)
        throw new Error(
          `Upgrade to ${targetVersion} failed health verification and automatically rolled back to ${previousVersion}: ${detail}`,
          { cause: healthError },
        )
      }
    }
    throw healthError
  }

  const keep = new Set<string>([targetVersion])
  if (previousVersion !== undefined) keep.add(previousVersion)
  const prunedSlots = await pruneReleaseSlots(options.paths, keep)
  pruneObsoletePartialArchives(options.paths.releasesDir, keep)

  return {
    previousVersion,
    targetVersion,
    prunedSlots,
  }
}

/**
 * Execute a release check or atomic dual-slot upgrade with automatic rollback on failed health verification.
 * @param options - Paths, config, daemon hooks, and version/mirror flags.
 * @returns Structured upgrade outcome.
 */
export async function performUpgrade(options: PerformUpgradeOptions): Promise<UpgradeResult> {
  const platform = options.platform ?? process.platform
  const mirror = options.mirrorOverride ?? options.config.mirror
  const fetchFn: FetchLike = options.fetchImpl ?? createProxyAwareFetch({
    configProxy: options.config.proxy,
    proxyOverride: options.proxyOverride,
    platform,
  })
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS
  const previousVersion = readCurrentVersion(options.paths.currentFile)

  if (options.applyStagedOnly === true) {
    const stagedTarget = options.requestedVersion !== undefined
      ? normalizeVersionTag(options.requestedVersion)
      : findReadyStagedUpgradeVersion(options.paths, previousVersion, platform)
    if (
      stagedTarget === undefined
      || (previousVersion !== undefined && compareVersions(stagedTarget, previousVersion) <= 0 && options.force !== true)
      || !isStagedReleaseSlotReady(options.paths.releasesDir, stagedTarget, platform)
    ) {
      return {
        outcome: 'up-to-date',
        previousVersion,
        targetVersion: previousVersion ?? 'none',
        prunedSlots: [],
        resolvedSource: 'local-staged',
        usedFallback: false,
        usedOfflineStaged: true,
      }
    }
    const activation = await activateStagedRelease({
      paths: options.paths,
      targetVersion: stagedTarget,
      previousVersion,
      hooks: options.hooks,
      healthTimeoutMs,
      platform,
    })
    return {
      outcome: 'upgraded',
      previousVersion: activation.previousVersion,
      targetVersion: activation.targetVersion,
      prunedSlots: activation.prunedSlots,
      resolvedSource: 'local-staged',
      usedFallback: false,
      usedOfflineStaged: true,
    }
  }

  const activeSlotManifest = previousVersion !== undefined
    ? readSlotReleaseManifest(resolveReleaseSlotPaths(options.paths.releasesDir, previousVersion, platform))
    : undefined
  const effectiveFallback = resolveEffectiveFallbackMirror({
    override: options.fallbackMirrorOverride,
    configFallback: options.config.fallbackMirror,
    builtInFallback: activeSlotManifest?.fallbackMirror,
  })
  const fallbackMirrors = effectiveFallback !== undefined ? [effectiveFallback] : []

  let manifestResult: FetchReleaseManifestResult
  try {
    manifestResult = await fetchReleaseManifestWithSource({
      repo: options.config.repo,
      mirror,
      fallbackMirrors,
      version: options.requestedVersion,
      fetchImpl: fetchFn,
      onFallback: options.onFallback,
    })
  } catch (manifestError) {
    if (options.checkOnly !== true && options.force !== true && options.requestedVersion === undefined) {
      const offlineStaged = findReadyStagedUpgradeVersion(options.paths, previousVersion, platform)
      if (offlineStaged !== undefined) {
        const reason = manifestError instanceof Error ? manifestError.message : String(manifestError)
        options.onOfflineStagedFallback?.({ targetVersion: offlineStaged, reason })
        const activation = await activateStagedRelease({
          paths: options.paths,
          targetVersion: offlineStaged,
          previousVersion,
          hooks: options.hooks,
          healthTimeoutMs,
          platform,
        })
        return {
          outcome: 'upgraded',
          previousVersion: activation.previousVersion,
          targetVersion: activation.targetVersion,
          prunedSlots: activation.prunedSlots,
          resolvedSource: 'local-staged',
          usedFallback: true,
          usedOfflineStaged: true,
        }
      }
    }
    throw manifestError
  }
  const { manifest } = manifestResult
  const targetVersion = manifest.editionVersion

  const isUpToDate = previousVersion !== undefined && (
    options.requestedVersion !== undefined
      ? compareVersions(targetVersion, previousVersion) === 0
      : compareVersions(targetVersion, previousVersion) <= 0
  )

  if (options.checkOnly === true) {
    return {
      outcome: isUpToDate ? 'up-to-date' : 'update-available',
      previousVersion,
      targetVersion,
      manifest,
      prunedSlots: [],
      resolvedSource: manifestResult.source.label,
      usedFallback: manifestResult.source.isFallback,
    }
  }

  if (isUpToDate && options.force !== true) {
    return {
      outcome: 'up-to-date',
      previousVersion,
      targetVersion,
      manifest,
      prunedSlots: [],
      resolvedSource: manifestResult.source.label,
      usedFallback: manifestResult.source.isFallback,
    }
  }

  const finalSlot = resolveReleaseSlotPaths(options.paths.releasesDir, targetVersion, platform)
  if (
    options.force !== true
    && previousVersion !== targetVersion
    && isStagedReleaseSlotReady(options.paths.releasesDir, targetVersion, platform)
  ) {
    const activation = await activateStagedRelease({
      paths: options.paths,
      targetVersion,
      previousVersion,
      hooks: options.hooks,
      healthTimeoutMs,
      platform,
    })
    return {
      outcome: 'upgraded',
      previousVersion: activation.previousVersion,
      targetVersion: activation.targetVersion,
      manifest,
      prunedSlots: activation.prunedSlots,
      resolvedSource: manifestResult.source.label,
      usedFallback: manifestResult.source.isFallback,
    }
  }

  const target = options.targetOverride ?? resolveHostReleaseTarget(platform, process.arch)
  const asset = manifest.assets[target]
  if (asset === undefined) {
    throw new Error(`Release ${manifest.tag} does not publish an archive for target ${target}`)
  }

  const allSources = resolveReleaseSources(options.config.repo, mirror, fallbackMirrors)
  const preferredArchiveSources: ReleaseSourceCandidate[] = [
    manifestResult.source,
    ...allSources.filter(candidate => candidate.label !== manifestResult.source.label),
  ]

  mkdirSync(options.paths.releasesDir, { recursive: true })
  pruneObsoletePartialArchives(options.paths.releasesDir, new Set<string>([targetVersion]))
  const partialArchive = join(options.paths.releasesDir, `.partial-${targetVersion}--${asset.file}`)
  const stagingSlotName = `.staging-${targetVersion}-${randomUUID()}`
  const stagingSlotDir = join(options.paths.releasesDir, stagingSlotName)

  let archiveSource: ReleaseSourceCandidate
  let archiveConsumed = false
  try {
    archiveSource = await downloadVerifiedArchiveFromSources(
      preferredArchiveSources,
      `releases/download/${manifest.tag}/${asset.file}`,
      asset.sha256,
      partialArchive,
      fetchFn,
      options.onFallback,
      { expectedBytes: asset.bytes },
    )
    extractReleaseArchive(partialArchive, stagingSlotDir, platform)
    validateExtractedSlot(resolveReleaseSlotPaths(options.paths.releasesDir, stagingSlotName, platform))
    archiveConsumed = true
  } finally {
    if (archiveConsumed) {
      removePartialArchive(partialArchive)
    }
  }

  const wasRunning = options.hooks.isRunning()

  try {
    if (wasRunning || previousVersion === targetVersion) {
      await options.hooks.stop()
    }
    await replaceDirectoryWithRetry(stagingSlotDir, finalSlot.slotDir)

    writeCurrentVersion(options.paths.currentFile, targetVersion)
    options.hooks.syncShims()

    try {
      await options.hooks.startAndVerify(healthTimeoutMs)
    } catch (healthError) {
      await options.hooks.stop()
      rmSync(finalSlot.slotDir, { recursive: true, force: true })
      if (previousVersion !== undefined && previousVersion !== targetVersion) {
        const previousSlot = resolveReleaseSlotPaths(options.paths.releasesDir, previousVersion, platform)
        if (existsSync(previousSlot.nodeExecutable)) {
          writeCurrentVersion(options.paths.currentFile, previousVersion)
          options.hooks.syncShims()
          if (wasRunning) {
            await options.hooks.startAndVerify(healthTimeoutMs, { verifyCoreStartup: false })
          }
          const detail = healthError instanceof Error ? healthError.message : String(healthError)
          throw new Error(
            `Upgrade to ${targetVersion} failed health verification and automatically rolled back to ${previousVersion}: ${detail}`,
            { cause: healthError },
          )
        }
      }
      throw healthError
    }
  } finally {
    rmSync(stagingSlotDir, { recursive: true, force: true })
  }

  const keep = new Set<string>([targetVersion])
  if (previousVersion !== undefined) keep.add(previousVersion)
  const prunedSlots = await pruneReleaseSlots(options.paths, keep)
  pruneObsoletePartialArchives(options.paths.releasesDir, keep)

  return {
    outcome: 'upgraded',
    previousVersion,
    targetVersion,
    manifest,
    prunedSlots,
    resolvedSource: archiveSource.label,
    usedFallback: archiveSource.isFallback,
  }
}

/** Outcome returned by `performRollback`. */
export interface RollbackResult {
  /** Version deactivated by the rollback. */
  readonly fromVersion?: string | undefined
  /** Version activated by the rollback. */
  readonly toVersion: string
}

/**
 * Atomically switch `current` back to the retained previous slot and restart the daemon if active.
 * @param paths - Resolved installation paths.
 * @param hooks - Daemon lifecycle hooks.
 * @param options - Optional health timeout and platform override.
 * @returns Activated fallback version details.
 */
export async function performRollback(
  paths: ReinsPaths,
  hooks: DaemonTransactionHooks,
  options: { readonly healthTimeoutMs?: number; readonly platform?: NodeJS.Platform } = {},
): Promise<RollbackResult> {
  const platform = options.platform ?? process.platform
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS
  const fromVersion = readCurrentVersion(paths.currentFile)
  const targetVersion = resolveRollbackTarget(paths, platform)
  if (targetVersion === undefined) {
    throw new Error('No previous release slot is available for rollback under releases/')
  }
  const targetSlot = resolveReleaseSlotPaths(paths.releasesDir, targetVersion, platform)
  validateExtractedSlot(targetSlot)

  const wasRunning = hooks.isRunning()
  if (wasRunning) {
    await hooks.stop()
  }
  writeCurrentVersion(paths.currentFile, targetVersion)
  hooks.syncShims()
  if (wasRunning) {
    await hooks.startAndVerify(healthTimeoutMs, { verifyCoreStartup: false })
  }
  return { fromVersion, toVersion: targetVersion }
}
