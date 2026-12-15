/**
 * Shared constants, path layout, validated manifests, SemVer comparison, and rotating log writer for the Reins distribution runtime.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Default GitHub repository hosting public Reins releases. */
export const DEFAULT_GITHUB_REPO = 'dqrcsc/deepseek-harness'

/** Default loopback host bound by the background Web daemon. */
export const DEFAULT_REINS_HOST = '127.0.0.1'

/** Default loopback port bound by the background Web daemon (distinct from source mode's 3080). */
export const DEFAULT_REINS_PORT = 3180

/** Maximum bytes per rotating daemon log file before rolling to `.1` (10 MiB). */
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024

/** Default background auto-update toggle (`true`). */
export const DEFAULT_AUTO_UPDATE = true

/** Default background update polling interval in minutes (`30`). */
export const DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES = 30

/** Minimum supported background update polling interval in minutes (`5`). */
export const MIN_UPDATE_CHECK_INTERVAL_MINUTES = 5

/** Maximum supported background update polling interval in minutes (`1440` / 24 hours). */
export const MAX_UPDATE_CHECK_INTERVAL_MINUTES = 1440

/** Environment variable injected into the daemon child pointing to `<root>/run`. */
export const REINS_UPDATE_RUN_DIR_ENV = 'REINS_UPDATE_RUN_DIR'

/** Optional command aliases mapping to the custom brand presets. */
export const SUPPORTED_ALIASES = ['loom', 'lumen'] as const

/** Optional brand alias command name. */
export type BrandAliasName = (typeof SUPPORTED_ALIASES)[number]

/** Supported CLI command entry names (`reins` primary plus optional brand aliases). */
export type BrandCommandName = 'reins' | BrandAliasName

/** Release target triples published to GitHub Releases. */
export const RELEASE_TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64'] as const

/** Supported prebuilt release target triple. */
export type ReleaseTarget = (typeof RELEASE_TARGETS)[number]

/** Display strings for the active CLI brand persona. */
export interface BrandIdentity {
  /** Canonical CLI command name (`reins`, `loom`, or `lumen`). */
  readonly command: BrandCommandName
  /** Bilingual brand title matching the Web UI preset. */
  readonly displayName: string
  /** English brand title for compact ASCII contexts. */
  readonly englishName: string
  /** Brand motto matching the Web UI Hero preset. */
  readonly motto: string
}

const BRAND_IDENTITIES: Readonly<Record<BrandCommandName, BrandIdentity>> = {
  reins: {
    command: 'reins',
    displayName: '执辔 Reins',
    englishName: 'Reins',
    motto: '执辔在手，算力随心驰骋',
  },
  loom: {
    command: 'loom',
    displayName: '灵枢 Loom',
    englishName: 'Loom',
    motto: '经纬既定，万象皆可编织',
  },
  lumen: {
    command: 'lumen',
    displayName: '澄明 Lumen',
    englishName: 'Lumen',
    motto: '心境澄明，繁杂皆有解法',
  },
}

/**
 * Resolve the brand persona from the invoked executable or shim basename.
 * @param invokedAs - Raw argv command name or file path.
 * @returns Matching brand identity, defaulting to `reins`.
 */
export function resolveBrandIdentity(invokedAs: string | undefined): BrandIdentity {
  if (invokedAs === undefined || invokedAs.trim() === '') return BRAND_IDENTITIES.reins
  const leaf = invokedAs.trim().split(/[/\\]+/u).pop() ?? ''
  const stem = leaf.replace(/\.(?:cmd|bat|exe|ps1|sh|mjs|js)$/iu, '').toLowerCase()
  if (stem === 'loom') return BRAND_IDENTITIES.loom
  if (stem === 'lumen') return BRAND_IDENTITIES.lumen
  return BRAND_IDENTITIES.reins
}

/**
 * Check whether a string names a supported optional brand alias (`loom` or `lumen`).
 * @param value - Candidate alias name.
 * @returns True when `value` is a supported brand alias.
 */
export function isBrandAliasName(value: string): value is BrandAliasName {
  return value === 'loom' || value === 'lumen'
}

/**
 * Check whether a string names a supported release target triple.
 * @param value - Candidate target string.
 * @returns True when `value` is `darwin-arm64`, `darwin-x64`, or `win32-x64`.
 */
export function isReleaseTarget(value: string): value is ReleaseTarget {
  return (RELEASE_TARGETS as readonly string[]).includes(value)
}

/**
 * Resolve the release target triple for a platform and CPU architecture.
 * @param platform - Node platform identifier.
 * @param arch - Node CPU architecture identifier.
 * @returns Matching release target triple.
 */
export function resolveHostReleaseTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTarget {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64'
  if (platform === 'win32' && arch === 'x64') return 'win32-x64'
  throw new Error(`Unsupported Reins platform/arch ${platform}-${arch}; supported targets: ${RELEASE_TARGETS.join(', ')}`)
}

/** Complete filesystem layout under one Reins installation root. */
export interface ReinsPaths {
  /** Installation root (`~/.reins` on macOS, `%LOCALAPPDATA%\Reins` on Windows). */
  readonly rootDir: string
  /** Plain-text file holding the active version directory name (for example `v1.0.0`). */
  readonly currentFile: string
  /** JSON host configuration file (`port`, `host`, `mirror`, `enabledAliases`). */
  readonly configFile: string
  /** User-PATH command directory holding `reins`, `loom`, and `lumen` shims. */
  readonly binDir: string
  /** Immutable versioned slots directory (`releases/<version>/`). */
  readonly releasesDir: string
  /** Runtime state directory (`0700` on POSIX) holding PID/status, URL token, and logs. */
  readonly runDir: string
  /** Persistent user data directory passed as `DSH_HOME` exclusively to the daemon child. */
  readonly dataDir: string
  /** Single-instance supervisor lock file inside `runDir`. */
  readonly supervisorLockFile: string
  /** Stop-request control signal file inside `runDir`. */
  readonly stopSignalFile: string
  /** JSON daemon state record inside `runDir`. */
  readonly statusFile: string
  /** Mode-0600 file holding the current process launch URL with `?token=...`. */
  readonly webUrlFile: string
  /** Rotating daemon stdout/stderr log file inside `runDir`. */
  readonly daemonLogFile: string
  /** Mode-0600 JSON file holding background auto-updater state inside `runDir`. */
  readonly updateStateFile: string
  /** Control signal file requesting an immediate background update check. */
  readonly updateCheckSignalFile: string
  /** Control signal file requesting activation and restart into a staged update version. */
  readonly updateApplySignalFile: string
}

/**
 * Resolve all filesystem paths for a Reins installation without mutating disk.
 * @param explicitRoot - Optional installation root override.
 * @param env - Environment mapping checked for `REINS_HOME` and `LOCALAPPDATA`.
 * @param platform - Target OS platform determining the default root location.
 * @returns Normalized absolute paths for the installation.
 */
export function resolveReinsPaths(
  explicitRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ReinsPaths {
  const envRoot = env.REINS_HOME?.trim()
  let baseRoot: string
  if (explicitRoot !== undefined && explicitRoot.trim() !== '') {
    baseRoot = explicitRoot.trim()
  } else if (envRoot !== undefined && envRoot !== '') {
    baseRoot = envRoot
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    baseRoot = localAppData !== undefined && localAppData !== ''
      ? join(localAppData, 'Reins')
      : join(homedir(), 'AppData', 'Local', 'Reins')
  } else {
    baseRoot = join(homedir(), '.reins')
  }
  const rootDir = resolve(baseRoot)
  const runDir = join(rootDir, 'run')
  return {
    rootDir,
    currentFile: join(rootDir, 'current'),
    configFile: join(rootDir, 'config.json'),
    binDir: join(rootDir, 'bin'),
    releasesDir: join(rootDir, 'releases'),
    runDir,
    dataDir: join(rootDir, 'data'),
    supervisorLockFile: join(runDir, 'supervisor.lock'),
    stopSignalFile: join(runDir, 'stop.signal'),
    statusFile: join(runDir, 'status.json'),
    webUrlFile: join(runDir, 'web-url.txt'),
    daemonLogFile: join(runDir, 'daemon.log'),
    updateStateFile: join(runDir, 'update-state.json'),
    updateCheckSignalFile: join(runDir, 'update-check.signal'),
    updateApplySignalFile: join(runDir, 'update-apply.signal'),
  }
}

/** Slot-internal paths for one unpacked version under `releases/<version>/`. */
export interface ReleaseSlotPaths {
  /** Root directory of the version slot (`releases/<version>`). */
  readonly slotDir: string
  /** Release build metadata file (`release.json`). */
  readonly releaseManifestFile: string
  /** Bundled standalone Node 24 executable (`node/bin/node` or `node/bin/node.exe`). */
  readonly nodeExecutable: string
  /** Deployed `@deepseek-ai/dsh` launcher (`app/node_modules/@deepseek-ai/dsh/lib/bin.js`). */
  readonly dshBinScript: string
  /** Bundled CLI entrypoint (`supervisor/cli.mjs`). */
  readonly cliScript: string
  /** Bundled background supervisor entrypoint (`supervisor/supervisor.mjs`). */
  readonly supervisorScript: string
}

/**
 * Resolve the executable and metadata paths within one unpacked release slot.
 * @param releasesDir - Parent `releases/` directory.
 * @param version - Normalized version directory name (such as `v1.0.0`).
 * @param platform - Target OS platform selecting `node` vs `node.exe`.
 * @returns Absolute paths inside the version slot.
 */
export function resolveReleaseSlotPaths(
  releasesDir: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): ReleaseSlotPaths {
  const slotDir = join(releasesDir, version)
  const nodeBinaryName = platform === 'win32' ? 'node.exe' : 'node'
  return {
    slotDir,
    releaseManifestFile: join(slotDir, 'release.json'),
    nodeExecutable: join(slotDir, 'node', 'bin', nodeBinaryName),
    dshBinScript: join(slotDir, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    cliScript: join(slotDir, 'supervisor', 'cli.mjs'),
    supervisorScript: join(slotDir, 'supervisor', 'supervisor.mjs'),
  }
}

/** Sentinel value for `config.fallbackMirror` or `--fallback-mirror` disabling built-in fallback mirrors. */
export const FALLBACK_MIRROR_DISABLED = 'off'

/** Sentinel value for `config.proxy` or `REINS_PROXY` disabling automatic proxy discovery. */
export const PROXY_DISABLED = 'off'

/** User-editable host configuration persisted in `config.json`. */
export interface ReinsConfig {
  /** Loopback port bound by `dsh --profile web`. */
  readonly port: number
  /** Bind address passed to `--host` (defaults to `127.0.0.1`). */
  readonly host: string
  /** Optional mirror base prefix prepended to GitHub Release URLs. */
  readonly mirror?: string | undefined
  /** Optional fallback static release mirror used when the primary source fails (`"off"` disables built-in fallback). */
  readonly fallbackMirror?: string | undefined
  /** Optional explicit HTTP(S) proxy URL for update checks/downloads (`"off"` disables auto-detected proxies). */
  readonly proxy?: string | undefined
  /** Enabled optional brand command aliases (`loom`, `lumen`). */
  readonly enabledAliases: readonly BrandAliasName[]
  /** GitHub repository slug (`owner/repo`) supplying release updates. */
  readonly repo: string
  /** Enable background update detection and silent staging (`true` by default). */
  readonly autoUpdate?: boolean | undefined
  /** Background update check interval in minutes (`30` by default, range `5..1440`). */
  readonly updateCheckIntervalMinutes?: number | undefined
}

/**
 * Validate a background update check interval in minutes (`5..1440`).
 * @param minutes - Candidate interval in minutes.
 * @returns Validated integer interval in minutes.
 */
export function validateUpdateCheckIntervalMinutes(minutes: number): number {
  if (
    !Number.isInteger(minutes)
    || minutes < MIN_UPDATE_CHECK_INTERVAL_MINUTES
    || minutes > MAX_UPDATE_CHECK_INTERVAL_MINUTES
  ) {
    throw new Error(
      `updateCheckIntervalMinutes must be an integer between ${String(MIN_UPDATE_CHECK_INTERVAL_MINUTES)} and ${String(MAX_UPDATE_CHECK_INTERVAL_MINUTES)}; received ${String(minutes)}`,
    )
  }
  return minutes
}

/**
 * Check whether a fallback-mirror setting explicitly disables fallback mirrors (`off` or `none`).
 * @param value - Candidate setting string.
 * @returns True when `value` explicitly disables fallback mirrors.
 */
export function isFallbackMirrorDisabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === FALLBACK_MIRROR_DISABLED || normalized === 'none'
}

/**
 * Check whether a proxy setting explicitly disables automatic proxy discovery (`off`, `none`, or `direct`).
 * @param value - Candidate proxy setting string.
 * @returns True when `value` explicitly disables proxy usage.
 */
export function isProxyDisabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === PROXY_DISABLED || normalized === 'none' || normalized === 'direct'
}

/**
 * Validate and normalize an HTTP(S) proxy URL.
 * @param raw - Raw proxy URL input (such as `http://127.0.0.1:7890`).
 * @param label - Human-readable label for validation errors.
 * @returns Normalized HTTP(S) proxy URL string.
 */
export function normalizeHttpProxyUrl(raw: string, label = 'proxy'): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error) {
    throw new Error(`Invalid ${label} ${JSON.stringify(raw)}; expected an http:// or https:// proxy URL`, { cause: error })
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    throw new Error(`Invalid ${label} ${JSON.stringify(raw)}; expected an http:// or https:// proxy URL`)
  }
  return trimmed
}

/**
 * Validate and normalize an HTTP(S) mirror URL by trimming whitespace and trailing slashes.
 * @param raw - Raw mirror URL input.
 * @param label - Human-readable label for validation errors.
 * @returns Normalized HTTP(S) URL without trailing slashes.
 */
export function normalizeHttpMirrorUrl(raw: string, label: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (!/^https?:\/\/\S+$/iu.test(trimmed)) {
    throw new Error(`Invalid ${label} ${JSON.stringify(raw)}; expected an http:// or https:// URL`)
  }
  return trimmed
}

/**
 * Check whether an arbitrary JSON value is a non-array object record.
 * @param value - Parsed JSON value.
 * @returns True when `value` is a plain object record.
 */
export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a TCP port integer in the non-privileged user range `1024..65535`.
 * @param port - Candidate port number.
 * @returns Validated port integer.
 */
export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Port must be an integer between 1024 and 65535; received ${String(port)}`)
  }
  return port
}

/**
 * Atomically write UTF-8 text to `filePath` via a sibling temporary file.
 * @param filePath - Destination file path.
 * @param content - UTF-8 text content.
 * @param mode - Optional POSIX file mode (such as `0o600`).
 */
export function atomicWriteText(filePath: string, content: string, mode?: number): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tempPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tempPath, content, mode !== undefined ? { encoding: 'utf8', mode } : { encoding: 'utf8' })
    if (mode !== undefined && process.platform !== 'win32') {
      chmodSync(tempPath, mode)
    }
    renameSync(tempPath, filePath)
  } finally {
    rmSync(tempPath, { force: true })
  }
}

/**
 * Read `config.json`, returning defaults when absent.
 * @param configFile - Path to `config.json`.
 * @returns Validated host configuration.
 */
export function readReinsConfig(configFile: string): ReinsConfig {
  if (!existsSync(configFile)) {
    return {
      port: DEFAULT_REINS_PORT,
      host: DEFAULT_REINS_HOST,
      enabledAliases: [...SUPPORTED_ALIASES],
      repo: DEFAULT_GITHUB_REPO,
      autoUpdate: DEFAULT_AUTO_UPDATE,
      updateCheckIntervalMinutes: DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
    }
  }
  const parsed: unknown = JSON.parse(readFileSync(configFile, 'utf8'))
  if (!isJsonRecord(parsed)) throw new Error(`Invalid Reins config file at ${configFile}: expected JSON object`)
  const port = parsed.port === undefined ? DEFAULT_REINS_PORT : validatePort(Number(parsed.port))
  const host = typeof parsed.host === 'string' && parsed.host.trim() !== '' ? parsed.host.trim() : DEFAULT_REINS_HOST
  const mirror = typeof parsed.mirror === 'string' && parsed.mirror.trim() !== ''
    ? parsed.mirror.trim().replace(/\/+$/u, '')
    : undefined
  const rawFallbackMirror = typeof parsed.fallbackMirror === 'string' ? parsed.fallbackMirror.trim() : ''
  const fallbackMirror = rawFallbackMirror === ''
    ? undefined
    : isFallbackMirrorDisabled(rawFallbackMirror)
      ? FALLBACK_MIRROR_DISABLED
      : rawFallbackMirror.replace(/\/+$/u, '')
  const rawProxy = typeof parsed.proxy === 'string' ? parsed.proxy.trim() : ''
  const proxy = rawProxy === ''
    ? undefined
    : isProxyDisabled(rawProxy)
      ? PROXY_DISABLED
      : normalizeHttpProxyUrl(rawProxy, 'proxy')
  const repo = typeof parsed.repo === 'string' && parsed.repo.trim() !== ''
    ? parsed.repo.trim()
    : DEFAULT_GITHUB_REPO
  let enabledAliases: BrandAliasName[] = [...SUPPORTED_ALIASES]
  if (Array.isArray(parsed.enabledAliases)) {
    enabledAliases = parsed.enabledAliases.filter((item): item is BrandAliasName =>
      typeof item === 'string' && isBrandAliasName(item))
  }
  const autoUpdate = typeof parsed.autoUpdate === 'boolean' ? parsed.autoUpdate : DEFAULT_AUTO_UPDATE
  const updateCheckIntervalMinutes = parsed.updateCheckIntervalMinutes === undefined
    ? DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES
    : validateUpdateCheckIntervalMinutes(Number(parsed.updateCheckIntervalMinutes))
  return {
    port,
    host,
    ...(mirror !== undefined ? { mirror } : {}),
    ...(fallbackMirror !== undefined ? { fallbackMirror } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    enabledAliases,
    repo,
    autoUpdate,
    updateCheckIntervalMinutes,
  }
}

/**
 * Persist validated `ReinsConfig` to `config.json`.
 * @param configFile - Path to `config.json`.
 * @param config - Configuration fields to write.
 */
export function writeReinsConfig(configFile: string, config: ReinsConfig): void {
  validatePort(config.port)
  const fallbackValue = config.fallbackMirror?.trim()
  const normalizedFallback = fallbackValue !== undefined && fallbackValue !== ''
    ? (isFallbackMirrorDisabled(fallbackValue) ? FALLBACK_MIRROR_DISABLED : fallbackValue.replace(/\/+$/u, ''))
    : undefined
  const proxyValue = config.proxy?.trim()
  const normalizedProxy = proxyValue !== undefined && proxyValue !== ''
    ? (isProxyDisabled(proxyValue) ? PROXY_DISABLED : normalizeHttpProxyUrl(proxyValue, 'proxy'))
    : undefined
  const autoUpdate = config.autoUpdate ?? DEFAULT_AUTO_UPDATE
  const updateCheckIntervalMinutes = config.updateCheckIntervalMinutes === undefined
    ? DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES
    : validateUpdateCheckIntervalMinutes(config.updateCheckIntervalMinutes)
  const payload: Record<string, unknown> = {
    port: config.port,
    host: config.host,
    ...(config.mirror !== undefined && config.mirror !== '' ? { mirror: config.mirror.replace(/\/+$/u, '') } : {}),
    ...(normalizedFallback !== undefined ? { fallbackMirror: normalizedFallback } : {}),
    ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
    enabledAliases: [...new Set(config.enabledAliases)],
    repo: config.repo,
    autoUpdate,
    updateCheckIntervalMinutes,
  }
  atomicWriteText(configFile, `${JSON.stringify(payload, null, 2)}\n`)
}

/**
 * Read the active version slot name from `current`, or `undefined` when absent.
 * @param currentFile - Path to the `current` pointer file.
 * @returns Normalized version directory name, or `undefined`.
 */
export function readCurrentVersion(currentFile: string): string | undefined {
  if (!existsSync(currentFile)) return undefined
  const value = readFileSync(currentFile, 'utf8').trim()
  return value === '' ? undefined : value
}

/**
 * Atomically update the active version pointer file `current`.
 * @param currentFile - Path to the `current` pointer file.
 * @param version - Target version directory name (such as `v1.1.0`).
 */
export function writeCurrentVersion(currentFile: string, version: string): void {
  const normalized = normalizeVersionTag(version)
  atomicWriteText(currentFile, `${normalized}\n`)
}

/**
 * Normalize a version string or `reins-v*` Git tag to `v<major>.<minor>.<patch>[-prerelease]`.
 * @param raw - Raw version or Git tag (for example `reins-v1.2.0`, `v1.2.0`, or `1.2.0`).
 * @returns Canonical `v`-prefixed version string.
 */
export function normalizeVersionTag(raw: string): string {
  const trimmed = raw.trim().replace(/^reins-/iu, '')
  const withoutV = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(withoutV)) {
    throw new Error(`Invalid edition version ${JSON.stringify(raw)}; expected semver such as v1.0.0 or reins-v1.0.0`)
  }
  return `v${withoutV}`
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function parseSemverParts(raw: string): ParsedSemver {
  const normalized = normalizeVersionTag(raw).slice(1)
  const hyphenIndex = normalized.indexOf('-')
  const core = hyphenIndex >= 0 ? normalized.slice(0, hyphenIndex) : normalized
  const prerelease = hyphenIndex >= 0 ? normalized.slice(hyphenIndex + 1).split('.') : []
  const parts = core.split('.').map(part => Number.parseInt(part, 10))
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    prerelease,
  }
}

/**
 * Compare two SemVer edition versions (`-1` when `left < right`, `0` when equal, `1` when `left > right`).
 * @param left - First version string.
 * @param right - Second version string.
 * @returns `-1`, `0`, or `1`.
 */
export function compareVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseSemverParts(left)
  const b = parseSemverParts(right)
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const leftId = a.prerelease[i]
    const rightId = b.prerelease[i]
    if (leftId === undefined) return -1
    if (rightId === undefined) return 1
    if (leftId === rightId) continue
    const leftNumeric = /^\d+$/u.test(leftId)
    const rightNumeric = /^\d+$/u.test(rightId)
    if (leftNumeric && rightNumeric) {
      return Number.parseInt(leftId, 10) < Number.parseInt(rightId, 10) ? -1 : 1
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftId < rightId ? -1 : 1
  }
  return 0
}

/** Build metadata written to `<slot>/release.json`. */
export interface ReleaseManifest {
  /** Schema version (`1`). */
  readonly schemaVersion: 1
  /** Canonical `v`-prefixed Reins edition version (for example `v1.0.0`). */
  readonly editionVersion: string
  /** Upstream DSH core version from root `package.json`. */
  readonly dshCoreVersion: string
  /** Short Git commit hash built into this slot. */
  readonly commit: string
  /** Bundled Node.js version string. */
  readonly nodeVersion: string
  /** Target platform-arch triple (`darwin-arm64`, `darwin-x64`, or `win32-x64`). */
  readonly target: ReleaseTarget
  /** ISO-8601 build timestamp. */
  readonly builtAt: string
  /** Source GitHub repository slug (`owner/repo`). */
  readonly repo: string
  /** Optional built-in fallback static release mirror injected at build time. */
  readonly fallbackMirror?: string | undefined
}

/**
 * Parse and validate a `release.json` manifest payload.
 * @param value - Parsed JSON input.
 * @returns Validated `ReleaseManifest`.
 */
export function parseReleaseManifest(value: unknown): ReleaseManifest {
  if (!isJsonRecord(value) || value.schemaVersion !== 1) {
    throw new Error('Invalid release.json: expected schemaVersion 1')
  }
  const { editionVersion, dshCoreVersion, commit, nodeVersion, target, builtAt, repo, fallbackMirror } = value
  if (
    typeof editionVersion !== 'string'
    || typeof dshCoreVersion !== 'string'
    || typeof commit !== 'string'
    || typeof nodeVersion !== 'string'
    || typeof target !== 'string'
    || !isReleaseTarget(target)
    || typeof builtAt !== 'string'
    || typeof repo !== 'string'
  ) {
    throw new Error('Invalid release.json: missing required string fields or unsupported target')
  }
  const normalizedFallback = typeof fallbackMirror === 'string' && fallbackMirror.trim() !== ''
    ? fallbackMirror.trim().replace(/\/+$/u, '')
    : undefined
  return {
    schemaVersion: 1,
    editionVersion: normalizeVersionTag(editionVersion),
    dshCoreVersion,
    commit,
    nodeVersion,
    target,
    builtAt,
    repo,
    ...(normalizedFallback !== undefined ? { fallbackMirror: normalizedFallback } : {}),
  }
}

/** Single platform archive descriptor inside `latest.json`. */
export interface ReleaseAssetDescriptor {
  /** Archive filename attached to the GitHub Release. */
  readonly file: string
  /** Lowercase hexadecimal SHA-256 digest of the archive bytes. */
  readonly sha256: string
  /** Archive size in bytes. */
  readonly bytes: number
}

/** Public release index `latest.json` uploaded to GitHub Releases for API-free update checks. */
export interface LatestReleaseManifest {
  /** Schema version (`1`). */
  readonly schemaVersion: 1
  /** Canonical `v`-prefixed edition version (such as `v1.1.0`). */
  readonly editionVersion: string
  /** Git tag carrying the release assets (such as `reins-v1.1.0`). */
  readonly tag: string
  /** Upstream DSH core version bundled in this release. */
  readonly dshCoreVersion: string
  /** Short Git commit hash. */
  readonly commit: string
  /** ISO-8601 publication timestamp. */
  readonly publishedAt: string
  /** Per-target archive descriptors. */
  readonly assets: Partial<Record<ReleaseTarget, ReleaseAssetDescriptor>>
}

/**
 * Parse and validate a `latest.json` manifest fetched during installation or upgrade.
 * @param value - Parsed JSON value.
 * @returns Validated `LatestReleaseManifest`.
 */
export function parseLatestReleaseManifest(value: unknown): LatestReleaseManifest {
  if (!isJsonRecord(value) || value.schemaVersion !== 1) {
    throw new Error('Invalid latest.json: expected schemaVersion 1')
  }
  const { editionVersion, tag, dshCoreVersion, commit, publishedAt, assets } = value
  if (
    typeof editionVersion !== 'string'
    || typeof tag !== 'string'
    || typeof dshCoreVersion !== 'string'
    || typeof commit !== 'string'
    || typeof publishedAt !== 'string'
    || !isJsonRecord(assets)
  ) {
    throw new Error('Invalid latest.json: missing required metadata fields')
  }
  const parsedAssets: Partial<Record<ReleaseTarget, ReleaseAssetDescriptor>> = {}
  for (const [key, rawAsset] of Object.entries(assets)) {
    if (!isReleaseTarget(key) || !isJsonRecord(rawAsset)) continue
    const { file, sha256, bytes } = rawAsset
    if (
      typeof file === 'string' && file !== ''
      && typeof sha256 === 'string' && /^[0-9a-f]{64}$/iu.test(sha256)
      && typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
    ) {
      parsedAssets[key] = { file, sha256: sha256.toLowerCase(), bytes }
    }
  }
  return {
    schemaVersion: 1,
    editionVersion: normalizeVersionTag(editionVersion),
    tag,
    dshCoreVersion,
    commit,
    publishedAt,
    assets: parsedAssets,
  }
}

/** Observable lifecycle states written to `run/status.json` by the supervisor. */
export type DaemonLifecycleState = 'starting' | 'running' | 'stopped' | 'port-conflict' | 'failed'

/** Daemon state snapshot persisted in `run/status.json`. */
export interface DaemonStatus {
  /** Lifecycle state of the background daemon. */
  readonly state: DaemonLifecycleState
  /** Supervisor OS process ID. */
  readonly pid: number
  /** Child `dsh --profile web` OS process ID when running. */
  readonly childPid?: number | undefined
  /** Bound loopback host. */
  readonly host: string
  /** Bound loopback port. */
  readonly port: number
  /** Active slot version (`v1.0.0`). */
  readonly version: string
  /** Clean origin URL without credentials (`http://127.0.0.1:3180/`). */
  readonly baseUrl: string
  /** ISO-8601 timestamp when this supervisor started. */
  readonly startedAt: string
  /** ISO-8601 timestamp of the latest status update. */
  readonly updatedAt: string
  /** Actionable failure or port-conflict diagnostic when `state` is `port-conflict` or `failed`. */
  readonly error?: string | undefined
  /** Non-empty diagnostic when core Web host plugins failed to activate during startup. */
  readonly startupError?: string | undefined
}

/**
 * Read `run/status.json` if present and syntactically valid.
 * @param statusFile - Path to `run/status.json`.
 * @returns Parsed `DaemonStatus`, or `undefined` when missing or unreadable.
 */
export function readDaemonStatus(statusFile: string): DaemonStatus | undefined {
  if (!existsSync(statusFile)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(statusFile, 'utf8'))
  } catch (error) {
    // Concurrent writes or truncated crashes yield undefined so callers treat status as absent.
    void error
    return undefined
  }
  if (!isJsonRecord(parsed)) return undefined
  const { state, pid, childPid, host, port, version, baseUrl, startedAt, updatedAt, error, startupError } = parsed
  if (
    (state !== 'starting' && state !== 'running' && state !== 'stopped' && state !== 'port-conflict' && state !== 'failed')
    || typeof pid !== 'number'
    || typeof host !== 'string'
    || typeof port !== 'number'
    || typeof version !== 'string'
    || typeof baseUrl !== 'string'
    || typeof startedAt !== 'string'
    || typeof updatedAt !== 'string'
  ) {
    return undefined
  }
  return {
    state,
    pid,
    ...(typeof childPid === 'number' ? { childPid } : {}),
    host,
    port,
    version,
    baseUrl,
    startedAt,
    updatedAt,
    ...(typeof error === 'string' ? { error } : {}),
    ...(typeof startupError === 'string' && startupError !== '' ? { startupError } : {}),
  }
}

/** Observable lifecycle phases of the background Reins auto-updater. */
export type ReinsUpdatePhase = 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'

/** Persisted background auto-update status written to `run/update-state.json`. */
export interface ReinsUpdateState {
  /** Schema version (`1`). */
  readonly schemaVersion: 1
  /** Current background updater phase. */
  readonly phase: ReinsUpdatePhase
  /** Currently active running slot version (such as `v1.0.9`). */
  readonly currentVersion: string
  /** Candidate or staged target version when an update is being fetched, ready, or installing. */
  readonly targetVersion?: string | undefined
  /** Download progress percentage (`0..100`) while `phase === 'downloading'`. */
  readonly percent?: number | undefined
  /** Label of the source serving the update (such as CVM mirror URL or `GitHub`). */
  readonly resolvedSource?: string | undefined
  /** ISO-8601 timestamp of the latest completed or attempted update check. */
  readonly checkedAt?: string | undefined
  /** ISO-8601 timestamp when the staged update finished verification. */
  readonly downloadedAt?: string | undefined
  /** ISO-8601 timestamp when this state record was persisted. */
  readonly updatedAt: string
  /** Concise diagnostic when `phase === 'error'`. */
  readonly error?: string | undefined
}

const VALID_UPDATE_PHASES: ReadonlySet<string> = new Set<ReinsUpdatePhase>([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'ready',
  'installing',
  'error',
])

/**
 * Read `run/update-state.json` if present and valid.
 * @param stateFile - Path to `run/update-state.json`.
 * @returns Validated `ReinsUpdateState`, or `undefined` when missing or unreadable.
 */
export function readReinsUpdateState(stateFile: string): ReinsUpdateState | undefined {
  if (!existsSync(stateFile)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch (error) {
    // Mid-write or truncated state files are ignored safely.
    void error
    return undefined
  }
  if (!isJsonRecord(parsed) || parsed.schemaVersion !== 1) return undefined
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
    || !VALID_UPDATE_PHASES.has(phase)
    || typeof currentVersion !== 'string'
    || typeof updatedAt !== 'string'
  ) {
    return undefined
  }
  return {
    schemaVersion: 1,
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
 * Atomically persist `ReinsUpdateState` with user-only `0o600` permissions on POSIX.
 * @param stateFile - Path to `run/update-state.json`.
 * @param state - Update state snapshot to write.
 */
export function writeReinsUpdateState(stateFile: string, state: ReinsUpdateState): void {
  atomicWriteText(stateFile, `${JSON.stringify(state, null, 2)}\n`, 0o600)
}

/** Control payload written to `run/update-apply.signal` when applying a staged release. */
export interface ReinsUpdateApplyRequest {
  /** Target version directory name to activate (such as `v1.0.10`). */
  readonly targetVersion: string
  /** ISO-8601 timestamp when activation was requested. */
  readonly requestedAt: string
}

/**
 * Read and validate `run/update-apply.signal`.
 * @param signalFile - Path to `run/update-apply.signal`.
 * @returns Parsed request, or `undefined` when absent or malformed.
 */
export function readUpdateApplySignal(signalFile: string): ReinsUpdateApplyRequest | undefined {
  if (!existsSync(signalFile)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(signalFile, 'utf8'))
  } catch (error) {
    // Malformed or partial signal files are discarded by the caller.
    void error
    return undefined
  }
  if (!isJsonRecord(parsed) || typeof parsed.targetVersion !== 'string' || typeof parsed.requestedAt !== 'string') {
    return undefined
  }
  try {
    return {
      targetVersion: normalizeVersionTag(parsed.targetVersion),
      requestedAt: parsed.requestedAt,
    }
  } catch (error) {
    // Invalid semver tags inside apply signals are rejected safely.
    void error
    return undefined
  }
}

/**
 * Atomically write `run/update-apply.signal` with user-only `0o600` permissions.
 * @param signalFile - Path to `run/update-apply.signal`.
 * @param targetVersion - Staged target version to activate.
 */
export function writeUpdateApplySignal(signalFile: string, targetVersion: string): void {
  const payload: ReinsUpdateApplyRequest = {
    targetVersion: normalizeVersionTag(targetVersion),
    requestedAt: new Date().toISOString(),
  }
  atomicWriteText(signalFile, `${JSON.stringify(payload, null, 2)}\n`, 0o600)
}

/**
 * Persist `DaemonStatus` atomically with user-only `0o600` permissions on POSIX.
 * @param statusFile - Path to `run/status.json`.
 * @param status - Status record to write.
 */
export function writeDaemonStatus(statusFile: string, status: DaemonStatus): void {
  atomicWriteText(statusFile, `${JSON.stringify(status, null, 2)}\n`, 0o600)
}

/**
 * Probe whether an OS process ID currently exists.
 * @param pid - Process ID to test.
 * @returns True when the process is alive (`kill(pid, 0)` succeeds or reports `EPERM`).
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Compute the lowercase hexadecimal SHA-256 digest of a file via streaming reads.
 * @param filePath - Path of the file to hash.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex')
}

/**
 * Probe whether `host:port` can be bound on the local loopback interface.
 * @param host - Loopback IP address (such as `127.0.0.1`).
 * @param port - Candidate TCP port.
 * @returns True when the port is free to bind, false when already in use.
 */
export function probePortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer()
    server.unref()
    server.once('error', () => {
      resolvePromise(false)
    })
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => {
        resolvePromise(true)
      })
    })
  })
}

/**
 * Check whether the current ESM module was invoked directly as the Node process entrypoint,
 * resolving symlinks (`/var` -> `/private/var` on macOS) and 8.3 short paths on Windows.
 * @param metaUrl - `import.meta.url` of the candidate module.
 * @param argv1 - `process.argv[1]` value.
 * @returns True when `metaUrl` matches `argv1`.
 */
export function isExecutedAsMain(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (argv1 === undefined || argv1 === '') return false
  try {
    return realpathSync.native(fileURLToPath(metaUrl)) === realpathSync.native(resolve(argv1))
  } catch (error) {
    // Unmaterialized synthetic paths fall back to normalized file URL comparison.
    void error
    return metaUrl === pathToFileURL(resolve(argv1)).href
  }
}

/**
 * Extract the authenticated startup URL from a `dsh web:` console line.
 * @param line - Single stdout line emitted by `dsh --profile web`.
 * @returns Trimmed HTTP(S) launch URL when matched, otherwise `undefined`.
 */
export function extractWebLaunchUrl(line: string): string | undefined {
  const match = /^\s*dsh web:\s*(https?:\/\/\S+)\s*$/u.exec(line)
  return match?.[1]
}

/** Log marker written by the supervisor immediately before each `dsh --profile web` launch. */
export const SUPERVISOR_LAUNCH_MARKER = 'supervisor: launching Web host ('

const CORE_WEB_HOST_ENTRY_IDS: ReadonlySet<string> = new Set([
  'workspace',
  'workspace-controller',
  'session',
  'session-controller',
  'settings-controller',
  'typert',
  'typert-loader',
  'typert-gateway',
  'client-connection',
  'web-server',
  'web-runtime',
  'web-app',
  'ui-workspace',
  'ui-conversation',
  'ui-chat',
  'ui-sidebar',
])

const CORE_WEB_HOST_PACKAGES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-settings-controller',
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-typert-loader',
  '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar',
])

const INACTIVE_ENTRY_LINE_RE = /^\s*([A-Za-z0-9_.-]+)\s+\(([^)]+)\):\s*(.+)$/u
const FATAL_STARTUP_LINE_RE = /\bstartup failed:/u
const OFFICIAL_IMPORT_FAILURE_RE = /^failed to import:/u

/**
 * Inspect lines emitted during one `dsh --profile web` launch and report fatal core Web host startup failures.
 * Flags fatal `startup failed:` banners, any failure/pending status on core Web UI backbone plugins, and any
 * `failed to import:` error on an official `@deepseek-ai/dsh-*` package while ignoring third-party plugins and
 * transient LLM catalog network warnings.
 * @param lines - Output lines emitted during a single daemon launch.
 * @returns Concise diagnostic string when core startup failed, or `undefined` when healthy.
 */
export function detectCoreStartupFailure(lines: readonly string[]): string | undefined {
  const findings: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (FATAL_STARTUP_LINE_RE.test(line)) {
      findings.push(line)
      continue
    }
    const match = INACTIVE_ENTRY_LINE_RE.exec(line)
    if (match === null) continue
    const entryId = match[1] ?? ''
    const packageName = match[2] ?? ''
    const detail = match[3] ?? ''
    const isCoreEntry = CORE_WEB_HOST_ENTRY_IDS.has(entryId) || CORE_WEB_HOST_PACKAGES.has(packageName)
    const isBrokenOfficialImport = packageName.startsWith('@deepseek-ai/dsh-') && OFFICIAL_IMPORT_FAILURE_RE.test(detail)
    if (isCoreEntry || isBrokenOfficialImport) {
      findings.push(`${entryId} (${packageName}): ${detail}`)
    }
  }
  if (findings.length === 0) return undefined
  const preview = findings.slice(0, 3).join('; ')
  const extra = findings.length > 3 ? ` (+${String(findings.length - 3)} more)` : ''
  return `Core Web host plugin(s) failed to activate: ${preview}${extra}`
}

/**
 * Return the `daemon.log` lines belonging to the most recent `supervisor: launching Web host` attempt.
 * @param logFile - Path to `run/daemon.log`.
 * @returns Lines written after the latest launch banner, or an empty array when absent.
 */
export function readLatestLaunchLogLines(logFile: string): string[] {
  if (!existsSync(logFile)) return []
  const lines = readFileSync(logFile, 'utf8').split(/\r?\n/u)
  let lastLaunchIndex = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]?.includes(SUPERVISOR_LAUNCH_MARKER)) {
      lastLaunchIndex = i
      break
    }
  }
  return lastLaunchIndex >= 0 ? lines.slice(lastLaunchIndex + 1) : []
}

/** Size-bounded log writer that rolls `daemon.log` to `daemon.log.1` at `maxBytes`. */
export class RotatingLogWriter {
  private currentBytes: number

  /**
   * Create a rotating log writer targeting `logFile`.
   * @param logFile - Primary log file path (`run/daemon.log`).
   * @param maxBytes - Byte threshold triggering rotation to `<logFile>.1`.
   */
  constructor(
    private readonly logFile: string,
    private readonly maxBytes: number = DEFAULT_MAX_LOG_BYTES,
  ) {
    mkdirSync(dirname(logFile), { recursive: true })
    this.currentBytes = existsSync(logFile) ? statSync(logFile).size : 0
  }

  /**
   * Append a log line (automatically newline-terminated) and rotate if needed.
   * @param line - Text line to write.
   */
  writeLine(line: string): void {
    const formatted = line.endsWith('\n') ? line : `${line}\n`
    const byteLength = Buffer.byteLength(formatted, 'utf8')
    if (this.currentBytes > 0 && this.currentBytes + byteLength > this.maxBytes) {
      this.rotate()
    }
    appendFileSync(this.logFile, formatted, { encoding: 'utf8', mode: 0o600 })
    this.currentBytes += byteLength
  }

  private rotate(): void {
    const backup = `${this.logFile}.1`
    rmSync(backup, { force: true })
    if (existsSync(this.logFile)) {
      renameSync(this.logFile, backup)
    }
    this.currentBytes = 0
  }
}

/** Optional official bundles that Reins enables by default in its managed Web profile. */
export const REINS_DEFAULT_OPTIONAL_BUNDLES: readonly string[] = [
  '@deepseek-ai/dsh-client-ui-sidechat',
  '@deepseek-ai/dsh-experimental-client-ui-stats',
]

const REINS_WEB_BASE_BUNDLES: readonly string[] = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
]

const SEEDED_BUNDLES_MARKER_FILE = 'reins-seeded-bundles.json'

/** Result returned after reconciling Reins' default optional bundles into the managed Web profile. */
export interface ReinsSeededBundlesResult {
  /** Bundles appended during this reconciliation call. */
  readonly added: readonly string[]
  /** Absolute path to `<dataDir>/profiles/web/package.json`. */
  readonly profileManifestPath: string
}

/**
 * Seed Reins' default optional bundles into `<dataDir>/profiles/web/package.json` once per bundle name.
 * Bundles already recorded in `<dataDir>/reins-seeded-bundles.json` are never re-added if a user removes them.
 * @param dataDir - Reins isolated `DSH_HOME` data directory.
 * @param defaultBundles - Optional bundle names to seed once; defaults to {@link REINS_DEFAULT_OPTIONAL_BUNDLES}.
 * @returns Newly appended bundles and the profile manifest path.
 */
export function ensureReinsDefaultBundles(
  dataDir: string,
  defaultBundles: readonly string[] = REINS_DEFAULT_OPTIONAL_BUNDLES,
): ReinsSeededBundlesResult {
  const profileDir = join(dataDir, 'profiles', 'web')
  const profileManifestPath = join(profileDir, 'package.json')
  const markerPath = join(dataDir, SEEDED_BUNDLES_MARKER_FILE)

  const seeded = new Set<string>()
  if (existsSync(markerPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(markerPath, 'utf8'))
      if (isJsonRecord(parsed) && Array.isArray(parsed.seeded)) {
        for (const item of parsed.seeded) {
          if (typeof item === 'string' && item.trim() !== '') seeded.add(item)
        }
      }
    } catch (error) {
      // Malformed marker falls back to re-checking the profile manifest without losing user edits.
      void error
    }
  }

  const unseeded = defaultBundles.filter(name => !seeded.has(name))
  if (unseeded.length === 0) {
    return { added: [], profileManifestPath }
  }

  mkdirSync(profileDir, { recursive: true })
  const added: string[] = []
  if (!existsSync(profileManifestPath)) {
    const initialBundles = [...REINS_WEB_BASE_BUNDLES, ...unseeded]
    added.push(...unseeded)
    atomicWriteText(
      profileManifestPath,
      `${JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: {
          profile: {
            bundles: initialBundles,
          },
        },
      }, null, 2)}\n`,
    )
    const patchPath = join(profileDir, 'cordis.patch.yml')
    if (!existsSync(patchPath)) {
      atomicWriteText(patchPath, '[]\n')
    }
  } else {
    const rawManifest: unknown = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
    if (isJsonRecord(rawManifest)) {
      const dsh = isJsonRecord(rawManifest.dsh) ? { ...rawManifest.dsh } : {}
      const profile = isJsonRecord(dsh.profile) ? { ...dsh.profile } : {}
      const existing = Array.isArray(profile.bundles)
        ? profile.bundles.filter((entry): entry is string => typeof entry === 'string')
        : [...REINS_WEB_BASE_BUNDLES]
      const nextBundles = [...existing]
      for (const name of unseeded) {
        if (!nextBundles.includes(name)) {
          nextBundles.push(name)
          added.push(name)
        }
      }
      if (added.length > 0) {
        profile.bundles = nextBundles
        dsh.profile = profile
        atomicWriteText(profileManifestPath, `${JSON.stringify({ ...rawManifest, dsh }, null, 2)}\n`)
      }
    }
  }

  for (const name of unseeded) seeded.add(name)
  atomicWriteText(
    markerPath,
    `${JSON.stringify({ schemaVersion: 1, seeded: [...seeded] }, null, 2)}\n`,
  )
  return { added, profileManifestPath }
}
