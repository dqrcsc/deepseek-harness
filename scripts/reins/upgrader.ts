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
import {
  compareVersions,
  isFallbackMirrorDisabled,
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
 * Build the deduplicated ordered list of release source candidates (primary source first, then fallbacks).
 * @param repo - GitHub `owner/repo` slug.
 * @param mirror - Optional primary mirror prefix or template.
 * @param fallbackMirrors - Optional ordered fallback mirror URLs.
 * @returns Ordered non-empty candidate list.
 */
export function resolveReleaseSources(
  repo: string,
  mirror?: string,
  fallbackMirrors?: readonly string[],
): readonly ReleaseSourceCandidate[] {
  const trimmedPrimary = mirror?.trim().replace(/\/+$/u, '')
  const primary: ReleaseSourceCandidate = {
    label: trimmedPrimary !== undefined && trimmedPrimary !== '' ? trimmedPrimary : 'GitHub',
    isFallback: false,
    buildUrl: (assetPath: string) => buildReleaseAssetUrl(repo, assetPath, trimmedPrimary),
  }
  const candidates: ReleaseSourceCandidate[] = [primary]
  const probePath = 'releases/latest/download/latest.json'
  const seenUrls = new Set<string>([primary.buildUrl(probePath)])

  for (const rawFallback of fallbackMirrors ?? []) {
    const trimmed = rawFallback.trim().replace(/\/+$/u, '')
    if (trimmed === '' || isFallbackMirrorDisabled(trimmed)) continue
    const candidate: ReleaseSourceCandidate = {
      label: trimmed,
      isFallback: true,
      buildUrl: (assetPath: string) => buildFallbackReleaseAssetUrl(repo, assetPath, trimmed),
    }
    const probeUrl = candidate.buildUrl(probePath)
    if (seenUrls.has(probeUrl)) continue
    seenUrls.add(probeUrl)
    candidates.push(candidate)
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
  const sources = resolveReleaseSources(options.repo, options.mirror, options.fallbackMirrors)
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

    rmSync(destinationDir, { recursive: true, force: true })
    renameSync(payloadRoot, destinationDir)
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

/** Daemon control callbacks injected by the CLI into upgrade and rollback transactions. */
export interface DaemonTransactionHooks {
  /** Return whether the background daemon is currently alive. */
  readonly isRunning: () => boolean
  /** Gracefully stop the background daemon and wait for process exit. */
  readonly stop: () => Promise<void>
  /** Start the background daemon from the current slot and await readiness. */
  readonly startAndVerify: (timeoutMs: number) => Promise<void>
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
}

/** Outcome returned by `performUpgrade`. */
export interface UpgradeResult {
  /** Whether an update was applied, available (`--check`), or already current. */
  readonly outcome: 'upgraded' | 'up-to-date' | 'update-available'
  /** Previously active slot version, if any. */
  readonly previousVersion?: string | undefined
  /** Target slot version evaluated or installed. */
  readonly targetVersion: string
  /** Remote manifest used for the check or upgrade. */
  readonly manifest: LatestReleaseManifest
  /** Obsolete slot names pruned after a successful upgrade. */
  readonly prunedSlots: readonly string[]
  /** Label of the release source that served the upgrade or check. */
  readonly resolvedSource?: string | undefined
  /** True when a fallback mirror served the upgrade or check. */
  readonly usedFallback?: boolean | undefined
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
): Promise<void> {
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

    const response = await fetchFn(url, { signal: controller.signal })
    clearTimeout(connectTimer)
    connectTimer = undefined

    if (!response.ok) {
      throw new Error(`Failed to download release archive (${String(response.status)} ${response.statusText}): ${url}`)
    }

    mkdirSync(join(destinationFile, '..'), { recursive: true })
    if (response.body !== null) {
      const writer = createWriteStream(destinationFile)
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
          if (chunk.value.byteLength > 0 && !writer.write(chunk.value)) {
            await once(writer, 'drain')
          }
        }
        checkWriterError()
        writer.end()
        await once(writer, 'finish')
      } catch (streamError) {
        writer.destroy()
        await reader.cancel().catch((cancelError: unknown) => {
          // Best-effort cancellation of an interrupted response body stream.
          void cancelError
        })
        throw streamError
      }
    } else {
      armStallTimer()
      const bytes = Buffer.from(await response.arrayBuffer())
      writeFileSync(destinationFile, bytes)
    }

    const actualSha256 = await sha256File(destinationFile)
    if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      rmSync(destinationFile, { force: true })
      throw new Error(
        `SHA-256 checksum mismatch for ${url}: expected ${expectedSha256.toLowerCase()}, got ${actualSha256}`,
      )
    }
  } catch (error) {
    rmSync(destinationFile, { force: true })
    throw error
  } finally {
    if (connectTimer !== undefined) clearTimeout(connectTimer)
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    if (totalTimer !== undefined) clearTimeout(totalTimer)
  }
}

async function downloadVerifiedArchiveFromSources(
  sources: readonly ReleaseSourceCandidate[],
  assetPath: string,
  expectedSha256: string,
  destinationFile: string,
  fetchFn: FetchLike,
  onFallback?: (event: FallbackAttemptEvent) => void,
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
      })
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
 * Execute a release check or atomic dual-slot upgrade with automatic rollback on failed health verification.
 * @param options - Paths, config, daemon hooks, and version/mirror flags.
 * @returns Structured upgrade outcome.
 */
export async function performUpgrade(options: PerformUpgradeOptions): Promise<UpgradeResult> {
  const platform = options.platform ?? process.platform
  const mirror = options.mirrorOverride ?? options.config.mirror
  const fetchFn: FetchLike = options.fetchImpl ?? fetch
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS
  const previousVersion = readCurrentVersion(options.paths.currentFile)
  const activeSlotManifest = previousVersion !== undefined
    ? readSlotReleaseManifest(resolveReleaseSlotPaths(options.paths.releasesDir, previousVersion, platform))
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
    version: options.requestedVersion,
    fetchImpl: fetchFn,
    onFallback: options.onFallback,
  })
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
  const tempArchive = join(options.paths.releasesDir, `.download-${randomUUID()}-${asset.file}`)
  const stagingSlotName = `.staging-${targetVersion}-${randomUUID()}`
  const stagingSlotDir = join(options.paths.releasesDir, stagingSlotName)

  let archiveSource: ReleaseSourceCandidate
  try {
    archiveSource = await downloadVerifiedArchiveFromSources(
      preferredArchiveSources,
      `releases/download/${manifest.tag}/${asset.file}`,
      asset.sha256,
      tempArchive,
      fetchFn,
      options.onFallback,
    )
    extractReleaseArchive(tempArchive, stagingSlotDir, platform)
    validateExtractedSlot(resolveReleaseSlotPaths(options.paths.releasesDir, stagingSlotName, platform))
  } finally {
    rmSync(tempArchive, { force: true })
  }

  const finalSlot = resolveReleaseSlotPaths(options.paths.releasesDir, targetVersion, platform)
  const wasRunning = options.hooks.isRunning()

  try {
    if (wasRunning || previousVersion === targetVersion) {
      await options.hooks.stop()
    }
    rmSync(finalSlot.slotDir, { recursive: true, force: true })
    renameSync(stagingSlotDir, finalSlot.slotDir)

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
            await options.hooks.startAndVerify(healthTimeoutMs)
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
    await hooks.startAndVerify(healthTimeoutMs)
  }
  return { fromVersion, toVersion: targetVersion }
}
