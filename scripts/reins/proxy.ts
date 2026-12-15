/**
 * Zero-dependency HTTP(S) proxy auto-discovery (explicit config, environment variables,
 * Windows Registry, macOS `scutil`) and proxy-aware `FetchLike` transport for Reins updates.
 */

import { spawnSync } from 'node:child_process'
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { isProxyDisabled, normalizeHttpProxyUrl } from './shared.ts'

/** Minimal fetch signature compatible with `upgrader.ts`. */
export type ProxyFetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** System proxy settings discovered from the host OS. */
export interface OsProxySettings {
  /** HTTP proxy URL (for example `http://127.0.0.1:7890`). */
  readonly httpProxy?: string | undefined
  /** HTTPS proxy URL (for example `http://127.0.0.1:7890`). */
  readonly httpsProxy?: string | undefined
  /** Comma- or semicolon-separated proxy bypass patterns. */
  readonly noProxy?: string | undefined
}

/** Source that supplied an effective proxy decision. */
export type ProxyResolutionOrigin = 'config' | 'env' | 'system' | 'disabled' | 'none'

/** Resolved proxy routing decision for one target URL. */
export interface ResolvedProxyDecision {
  /** Normalized HTTP(S) proxy URL when proxying is selected. */
  readonly proxyUrl?: string | undefined
  /** Source of the proxy configuration. */
  readonly origin: ProxyResolutionOrigin
  /** True when a configured/discovered proxy was skipped due to `NO_PROXY`. */
  readonly bypassed: boolean
}

/** Options controlling proxy discovery for a single URL or summary probe. */
export interface ProxyResolveOptions {
  /** Explicit proxy setting from `config.json` (`http(s)://...` or `off`). */
  readonly configProxy?: string | undefined
  /** Explicit CLI/env override (`REINS_PROXY`, taking precedence over `configProxy`). */
  readonly proxyOverride?: string | undefined
  /** Environment variables checked for `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`. */
  readonly env?: NodeJS.ProcessEnv | undefined
  /** Active OS platform for system proxy probing. */
  readonly platform?: NodeJS.Platform | undefined
  /** Optional pre-probed OS system proxy settings (skips spawning `reg.exe` / `scutil`). */
  readonly osProxy?: OsProxySettings | undefined
  /** Optional custom OS proxy probe callback (used for deterministic tests). */
  readonly probeOsProxy?: ((platform: NodeJS.Platform) => OsProxySettings | undefined) | undefined
}

/** Summary of active proxy configuration suitable for `reins doctor` and `reins config list`. */
export interface ProxyEnvironmentSummary {
  /** Primary source of the active proxy configuration. */
  readonly origin: ProxyResolutionOrigin
  /** Effective redacted HTTP proxy URL, if any. */
  readonly httpProxy?: string | undefined
  /** Effective redacted HTTPS proxy URL, if any. */
  readonly httpsProxy?: string | undefined
  /** Human-readable one-line status summary. */
  readonly summary: string
}

/** Options for {@link createProxyAwareFetch}. */
export interface ProxyFetchOptions extends ProxyResolveOptions {
  /** Underlying direct `fetch` implementation (defaults to global `fetch`). */
  readonly directFetchImpl?: ProxyFetchLike | undefined
  /** Direct connection/header probe timeout for bare-IP targets when an auto-discovered proxy is available (ms). */
  readonly directIpProbeTimeoutMs?: number | undefined
  /** Optional diagnostic callback invoked whenever a request switches between direct and proxied transport. */
  readonly onRoute?: ((event: { readonly url: string; readonly mode: 'direct' | 'proxy'; readonly proxyUrl?: string | undefined; readonly reason?: string | undefined }) => void) | undefined
}

const DEFAULT_DIRECT_IP_PROBE_TIMEOUT_MS = 4_000
const MAX_REDIRECTS = 10
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const PROXY_FALLBACK_STATUSES = new Set([400, 407, 502, 503, 504])
const BODY_LESS_STATUSES = new Set([101, 204, 205, 304])

/**
 * Strip embedded username/password credentials from a proxy URL before logging or display.
 * @param proxyUrl - Candidate proxy URL string.
 * @returns Redacted URL string safe for logs and CLI output.
 */
export function redactProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl)
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = ''
      parsed.password = ''
    }
    return parsed.href.replace(/\/+$/u, '')
  } catch (error) {
    // Unparseable strings are returned trimmed without throwing inside logging paths.
    void error
    return proxyUrl.trim()
  }
}

function normalizeCandidateProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  const withScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    return normalizeHttpProxyUrl(withScheme, 'proxy')
  } catch (error) {
    // Non-HTTP proxies (such as socks5://) or malformed values are skipped cleanly.
    void error
    return undefined
  }
}

function formatHostPortUrl(host: string, port: string): string | undefined {
  const cleanHost = host.trim()
  const cleanPort = port.trim()
  if (cleanHost === '' || !/^\d+$/u.test(cleanPort)) return undefined
  const portNum = Number.parseInt(cleanPort, 10)
  if (portNum <= 0 || portNum > 65535) return undefined
  if (/^https?:\/\//iu.test(cleanHost)) {
    return normalizeCandidateProxyUrl(`${cleanHost.replace(/\/+$/u, '')}:${cleanPort}`)
  }
  const formattedHost = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost
  return normalizeCandidateProxyUrl(`http://${formattedHost}:${cleanPort}`)
}

/**
 * Parse `reg.exe query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"` output.
 * @param stdout - Raw UTF-8 stdout returned by `reg.exe`.
 * @returns Discovered Windows system proxy settings when enabled, otherwise `undefined`.
 */
export function parseWindowsRegistryProxyOutput(stdout: string): OsProxySettings | undefined {
  let enabled = false
  let proxyServer: string | undefined
  let proxyOverride: string | undefined

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/u.exec(rawLine)
    if (match === null) continue
    const key = match[1]?.toLowerCase()
    const value = match[2]?.trim() ?? ''
    if (key === 'proxyenable') {
      enabled = value === '0x1' || value === '1'
    } else if (key === 'proxyserver') {
      proxyServer = value
    } else if (key === 'proxyoverride') {
      proxyOverride = value
    }
  }

  if (!enabled || proxyServer === undefined || proxyServer === '') return undefined

  let httpProxy: string | undefined
  let httpsProxy: string | undefined
  if (proxyServer.includes('=')) {
    for (const part of proxyServer.split(';')) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const scheme = part.slice(0, eq).trim().toLowerCase()
      const addr = part.slice(eq + 1).trim()
      if (scheme === 'http') {
        httpProxy = normalizeCandidateProxyUrl(addr)
      } else if (scheme === 'https') {
        httpsProxy = normalizeCandidateProxyUrl(addr)
      }
    }
  } else {
    const shared = normalizeCandidateProxyUrl(proxyServer)
    httpProxy = shared
    httpsProxy = shared
  }

  if (httpProxy === undefined && httpsProxy === undefined) return undefined
  const noProxy = proxyOverride !== undefined && proxyOverride !== ''
    ? proxyOverride.split(';').map(item => item.trim()).filter(item => item !== '').join(',')
    : undefined
  return {
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(noProxy !== undefined ? { noProxy } : {}),
  }
}

/**
 * Parse `scutil --proxy` output on macOS.
 * @param stdout - Raw UTF-8 stdout returned by `scutil --proxy`.
 * @returns Discovered macOS system proxy settings when enabled, otherwise `undefined`.
 */
export function parseMacScutilProxyOutput(stdout: string): OsProxySettings | undefined {
  const fields = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptionsArray = false

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (inExceptionsArray) {
      if (line === '}') {
        inExceptionsArray = false
        continue
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/u.exec(line)
      if (itemMatch?.[1] !== undefined && itemMatch[1].trim() !== '') {
        exceptions.push(itemMatch[1].trim())
      }
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/u.test(line)) {
      inExceptionsArray = true
      continue
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/u.exec(line)
    if (kvMatch?.[1] !== undefined && kvMatch[2] !== undefined) {
      fields.set(kvMatch[1], kvMatch[2].trim())
    }
  }

  const httpProxy = fields.get('HTTPEnable') === '1'
    ? formatHostPortUrl(fields.get('HTTPProxy') ?? '', fields.get('HTTPPort') ?? '')
    : undefined
  const httpsProxy = fields.get('HTTPSEnable') === '1'
    ? formatHostPortUrl(fields.get('HTTPSProxy') ?? '', fields.get('HTTPSPort') ?? '')
    : undefined

  if (httpProxy === undefined && httpsProxy === undefined) return undefined
  return {
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(exceptions.length > 0 ? { noProxy: exceptions.join(',') } : {}),
  }
}

/**
 * Probe OS-level HTTP(S) proxy settings on Windows (`reg.exe`) or macOS (`scutil --proxy`).
 * Returns `undefined` safely on unsupported platforms or probe failure.
 * @param platform - Active OS platform (defaults to `process.platform`).
 * @returns Discovered system proxy settings, or `undefined` when inactive/unavailable.
 */
export function detectOsSystemProxy(platform: NodeJS.Platform = process.platform): OsProxySettings | undefined {
  if (platform === 'win32') {
    const res = spawnSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2_000, windowsHide: true },
    )
    if (res.status !== 0 || typeof res.stdout !== 'string') return undefined
    return parseWindowsRegistryProxyOutput(res.stdout)
  }
  if (platform === 'darwin') {
    const res = spawnSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 2_000 })
    if (res.status !== 0 || typeof res.stdout !== 'string') return undefined
    return parseMacScutilProxyOutput(res.stdout)
  }
  return undefined
}

function defaultPortForProtocol(protocol: string): string {
  return protocol === 'https:' ? '443' : '80'
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function matchWildcardHost(hostname: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`, 'iu').test(hostname)
}

/**
 * Evaluate whether `targetUrl` matches a `NO_PROXY` / OS bypass rule list.
 * @param targetUrl - Destination URL being requested.
 * @param noProxyRaw - Comma- or semicolon-separated bypass list.
 * @returns True when `targetUrl` should connect directly without a proxy.
 */
export function shouldBypassProxy(targetUrl: URL, noProxyRaw: string | undefined): boolean {
  if (noProxyRaw === undefined || noProxyRaw.trim() === '') return false
  const hostname = stripIpv6Brackets(targetUrl.hostname).toLowerCase()
  const targetPort = targetUrl.port !== '' ? targetUrl.port : defaultPortForProtocol(targetUrl.protocol)

  for (const rawEntry of noProxyRaw.split(/[,;]+/u)) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!hostname.includes('.') || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
        return true
      }
      continue
    }

    // Handle macOS shorthand prefix rules such as `169.254/16`.
    const cidrMatch = /^(\d+\.\d+)(?:\.\d+)*\/(\d+)$/u.exec(entry)
    if (cidrMatch !== null) {
      const prefix = cidrMatch[1] ?? ''
      if (hostname === prefix || hostname.startsWith(`${prefix}.`)) return true
      continue
    }

    let patternHost = entry
    let patternPort: string | undefined
    if (entry.startsWith('[')) {
      const closeIdx = entry.indexOf(']')
      if (closeIdx > 0) {
        patternHost = entry.slice(1, closeIdx)
        if (entry[closeIdx + 1] === ':') patternPort = entry.slice(closeIdx + 2)
      }
    } else {
      const colonIdx = entry.lastIndexOf(':')
      if (colonIdx > 0 && entry.indexOf(':') === colonIdx && /^\d+$/u.test(entry.slice(colonIdx + 1))) {
        patternHost = entry.slice(0, colonIdx)
        patternPort = entry.slice(colonIdx + 1)
      }
    }

    if (patternPort !== undefined && patternPort !== targetPort) continue

    if (patternHost.startsWith('*.')) {
      const domain = patternHost.slice(2)
      if (domain !== '' && (hostname === domain || hostname.endsWith(`.${domain}`))) return true
      continue
    }
    if (patternHost.includes('*')) {
      if (matchWildcardHost(hostname, patternHost)) return true
      continue
    }
    const domain = patternHost.startsWith('.') ? patternHost.slice(1) : patternHost
    if (domain !== '' && (hostname === domain || hostname.endsWith(`.${domain}`))) return true
  }
  return false
}

function readEnvProxySettings(env: NodeJS.ProcessEnv): {
  readonly httpProxy?: string | undefined
  readonly httpsProxy?: string | undefined
  readonly noProxy?: string | undefined
} {
  const allProxy = normalizeCandidateProxyUrl(env.ALL_PROXY ?? env.all_proxy)
  const httpProxy = normalizeCandidateProxyUrl(env.HTTP_PROXY ?? env.http_proxy) ?? allProxy
  const httpsProxy = normalizeCandidateProxyUrl(env.HTTPS_PROXY ?? env.https_proxy) ?? httpProxy
  const noProxy = (env.NO_PROXY ?? env.no_proxy)?.trim()
  return {
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(noProxy !== undefined && noProxy !== '' ? { noProxy } : {}),
  }
}

function resolveConfiguredExplicitProxy(options: ProxyResolveOptions): {
  readonly disabled: boolean
  readonly proxyUrl?: string | undefined
} {
  const env = options.env ?? process.env
  const candidates = [options.proxyOverride, env.REINS_PROXY, options.configProxy]
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed === undefined || trimmed === '') continue
    if (isProxyDisabled(trimmed)) return { disabled: true }
    const normalized = normalizeCandidateProxyUrl(trimmed)
    if (normalized !== undefined) return { disabled: false, proxyUrl: normalized }
  }
  return { disabled: false }
}

/**
 * Resolve the effective proxy decision for one target URL using precedence:
 * explicit override/config (`REINS_PROXY` / `config.proxy`) > environment (`HTTP(S)_PROXY`) > OS system proxy.
 * @param targetUrl - Destination URL string or parsed `URL`.
 * @param options - Config, env, and optional OS proxy probe overrides.
 * @returns Effective proxy URL, origin, and bypass status.
 */
export function resolveProxyForUrl(
  targetUrl: string | URL,
  options: ProxyResolveOptions = {},
): ResolvedProxyDecision {
  const parsedTarget = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl
  const env = options.env ?? process.env
  const explicit = resolveConfiguredExplicitProxy(options)
  if (explicit.disabled) {
    return { origin: 'disabled', bypassed: false }
  }

  const envSettings = readEnvProxySettings(env)
  if (explicit.proxyUrl !== undefined) {
    if (shouldBypassProxy(parsedTarget, envSettings.noProxy)) {
      return { origin: 'config', bypassed: true }
    }
    return { proxyUrl: explicit.proxyUrl, origin: 'config', bypassed: false }
  }

  const envProxy = parsedTarget.protocol === 'https:' ? envSettings.httpsProxy : envSettings.httpProxy
  if (envProxy !== undefined) {
    if (shouldBypassProxy(parsedTarget, envSettings.noProxy)) {
      return { origin: 'env', bypassed: true }
    }
    return { proxyUrl: envProxy, origin: 'env', bypassed: false }
  }

  const platform = options.platform ?? process.platform
  const osSettings = options.osProxy !== undefined
    ? options.osProxy
    : (options.probeOsProxy ?? detectOsSystemProxy)(platform)
  if (osSettings !== undefined) {
    const osProxy = parsedTarget.protocol === 'https:'
      ? (osSettings.httpsProxy ?? osSettings.httpProxy)
      : (osSettings.httpProxy ?? osSettings.httpsProxy)
    if (osProxy !== undefined) {
      const combinedNoProxy = [envSettings.noProxy, osSettings.noProxy].filter(Boolean).join(',')
      if (shouldBypassProxy(parsedTarget, combinedNoProxy)) {
        return { origin: 'system', bypassed: true }
      }
      return { proxyUrl: osProxy, origin: 'system', bypassed: false }
    }
  }

  return { origin: 'none', bypassed: false }
}

/**
 * Produce a redacted human-readable summary of the active proxy configuration for diagnostics.
 * @param options - Config, env, and optional OS proxy probe overrides.
 * @returns Structured proxy summary safe for terminal display.
 */
export function describeEffectiveProxy(options: ProxyResolveOptions = {}): ProxyEnvironmentSummary {
  const explicit = resolveConfiguredExplicitProxy(options)
  if (explicit.disabled) {
    return { origin: 'disabled', summary: '已禁用 (off，强制直连)' }
  }
  if (explicit.proxyUrl !== undefined) {
    const safe = redactProxyUrl(explicit.proxyUrl)
    return { origin: 'config', httpProxy: safe, httpsProxy: safe, summary: `${safe} (config/REINS_PROXY)` }
  }

  const env = options.env ?? process.env
  const envSettings = readEnvProxySettings(env)
  if (envSettings.httpProxy !== undefined || envSettings.httpsProxy !== undefined) {
    const httpSafe = envSettings.httpProxy !== undefined ? redactProxyUrl(envSettings.httpProxy) : undefined
    const httpsSafe = envSettings.httpsProxy !== undefined ? redactProxyUrl(envSettings.httpsProxy) : undefined
    const label = httpSafe === httpsSafe
      ? (httpsSafe ?? httpSafe ?? '')
      : [httpSafe !== undefined ? `http=${httpSafe}` : '', httpsSafe !== undefined ? `https=${httpsSafe}` : '']
        .filter(Boolean)
        .join(', ')
    return {
      origin: 'env',
      ...(httpSafe !== undefined ? { httpProxy: httpSafe } : {}),
      ...(httpsSafe !== undefined ? { httpsProxy: httpsSafe } : {}),
      summary: `${label} (环境变量自动发现)`,
    }
  }

  const platform = options.platform ?? process.platform
  const osSettings = options.osProxy !== undefined
    ? options.osProxy
    : (options.probeOsProxy ?? detectOsSystemProxy)(platform)
  if (osSettings !== undefined && (osSettings.httpProxy !== undefined || osSettings.httpsProxy !== undefined)) {
    const httpSafe = osSettings.httpProxy !== undefined ? redactProxyUrl(osSettings.httpProxy) : undefined
    const httpsSafe = osSettings.httpsProxy !== undefined ? redactProxyUrl(osSettings.httpsProxy) : undefined
    const label = httpSafe === httpsSafe
      ? (httpsSafe ?? httpSafe ?? '')
      : [httpSafe !== undefined ? `http=${httpSafe}` : '', httpsSafe !== undefined ? `https=${httpsSafe}` : '']
        .filter(Boolean)
        .join(', ')
    return {
      origin: 'system',
      ...(httpSafe !== undefined ? { httpProxy: httpSafe } : {}),
      ...(httpsSafe !== undefined ? { httpsProxy: httpsSafe } : {}),
      summary: `${label} (系统代理自动发现)`,
    }
  }

  return { origin: 'none', summary: '未检测到代理 (直连)' }
}

function normalizeRequestHeaders(headersInit: RequestInit['headers']): Record<string, string> {
  const result: Record<string, string> = {}
  if (headersInit === undefined) return result
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      result[key] = value
    })
    return result
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      result[key] = value
    }
    return result
  }
  for (const [key, value] of Object.entries(headersInit)) {
    result[key] = value
  }
  return result
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (proxyUrl.username === '' && proxyUrl.password === '') return undefined
  const decodedUser = decodeURIComponent(proxyUrl.username)
  const decodedPass = decodeURIComponent(proxyUrl.password)
  return `Basic ${Buffer.from(`${decodedUser}:${decodedPass}`, 'utf8').toString('base64')}`
}

function incomingHeadersToWebHeaders(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  return headers
}

function abortReasonToError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  if (typeof reason === 'string' && reason !== '') return new Error(reason)
  return new Error('The operation was aborted')
}

function buildSingleUseHeaders(
  headers: Readonly<Record<string, string>>,
  targetHostHeader: string,
  proxyAuth: string | undefined,
  includeProxyConnectionClose: boolean,
): Record<string, string> {
  const outbound: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'host' || lower === 'connection' || lower === 'proxy-connection') continue
    outbound[key] = value
  }
  outbound.Host = targetHostHeader
  outbound.Connection = 'close'
  if (includeProxyConnectionClose) {
    outbound['Proxy-Connection'] = 'close'
  }
  if (proxyAuth !== undefined) {
    outbound['Proxy-Authorization'] = proxyAuth
  }
  return outbound
}

interface DestroyableHandle {
  readonly destroyed?: boolean
  readonly destroy: () => void
  readonly listenerCount?: (event: string) => number
  readonly on?: (event: string, listener: () => void) => unknown
}

function destroyQuietly(handle: DestroyableHandle | null | undefined): void {
  if (handle === null || handle === undefined || handle.destroyed === true) return
  if (handle.listenerCount !== undefined && handle.on !== undefined && handle.listenerCount('error') === 0) {
    handle.on('error', () => {
      // Intentional one-shot teardown suppresses late peer reset errors.
    })
  }
  handle.destroy()
}

function incomingMessageToWebStream(
  res: IncomingMessage,
  closeConnection: () => void,
  signal: AbortSignal | null | undefined,
): ReadableStream<Uint8Array> {
  let finished = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined

  const onAbort = (): void => {
    if (finished) return
    finished = true
    const err = signal !== null && signal !== undefined ? abortReasonToError(signal) : new Error('Aborted')
    closeConnection()
    streamController?.error(err)
  }

  const cleanupSignal = (): void => {
    if (signal !== null && signal !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (signal?.aborted === true) {
        finished = true
        const err = abortReasonToError(signal)
        closeConnection()
        controller.error(err)
        return
      }
      if (res.readableEnded) {
        finished = true
        controller.close()
        closeConnection()
        return
      }
      if (signal !== null && signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      res.on('data', (chunk: Buffer | string) => {
        if (finished) return
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        controller.enqueue(bytes)
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          res.pause()
        }
      })
      res.once('end', () => {
        if (finished) return
        finished = true
        cleanupSignal()
        controller.close()
        closeConnection()
      })
      res.on('error', (err) => {
        if (finished) return
        finished = true
        cleanupSignal()
        closeConnection()
        controller.error(err)
      })
      res.once('aborted', () => {
        if (finished) return
        finished = true
        cleanupSignal()
        closeConnection()
        controller.error(new Error('Upstream response aborted'))
      })
      res.once('close', () => {
        if (finished || res.complete) {
          closeConnection()
          return
        }
        finished = true
        cleanupSignal()
        closeConnection()
        controller.error(new Error('Upstream connection closed prematurely'))
      })
    },
    pull() {
      if (!finished) res.resume()
    },
    cancel() {
      if (finished) return
      finished = true
      cleanupSignal()
      closeConnection()
    },
  })
}

function performSingleProxiedRequest(
  targetUrl: URL,
  proxyUrl: URL,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal | null | undefined,
): Promise<{ readonly res: IncomingMessage; readonly close: () => void }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted === true) {
      rejectPromise(abortReasonToError(signal))
      return
    }

    const proxyHost = stripIpv6Brackets(proxyUrl.hostname)
    const proxyPort = proxyUrl.port !== ''
      ? Number.parseInt(proxyUrl.port, 10)
      : (proxyUrl.protocol === 'https:' ? 443 : 80)
    const proxyAuth = buildProxyAuthHeader(proxyUrl)
    const proxyRequestFn = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest

    const active: {
      req?: ClientRequest
      res?: IncomingMessage
      connectReq?: ClientRequest
      rawSocket?: DestroyableHandle
      tlsSocket?: DestroyableHandle
    } = {}

    let closed = false
    const closeConnection = (): void => {
      if (closed) return
      closed = true
      destroyQuietly(active.res)
      destroyQuietly(active.req)
      destroyQuietly(active.req?.socket)
      destroyQuietly(active.res?.socket)
      destroyQuietly(active.tlsSocket)
      destroyQuietly(active.rawSocket)
      destroyQuietly(active.connectReq)
      destroyQuietly(active.connectReq?.socket)
    }

    let settled = false
    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      closeConnection()
      rejectPromise(err)
    }

    const onAbort = (): void => {
      const err = signal !== null && signal !== undefined ? abortReasonToError(signal) : new Error('Aborted')
      finishError(err)
    }
    if (signal !== null && signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const handleResponse = (res: IncomingMessage): void => {
      active.res = res
      if (settled) {
        res.resume()
        closeConnection()
        return
      }
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ res, close: closeConnection })
    }

    if (targetUrl.protocol === 'http:') {
      const outboundHeaders = buildSingleUseHeaders(headers, targetUrl.host, proxyAuth, true)
      const req = proxyRequestFn(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: targetUrl.href,
          headers: outboundHeaders,
          agent: false,
        },
        handleResponse,
      )
      active.req = req
      req.on('error', (err) => {
        finishError(err)
      })
      req.end()
      return
    }

    // HTTPS target through HTTP(S) proxy via CONNECT tunnel.
    const targetHost = stripIpv6Brackets(targetUrl.hostname)
    const targetPort = targetUrl.port !== '' ? Number.parseInt(targetUrl.port, 10) : 443
    const authorityHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost
    const connectAuthority = `${authorityHost}:${String(targetPort)}`
    const connectHeaders: Record<string, string> = {
      Host: connectAuthority,
    }
    if (proxyAuth !== undefined) {
      connectHeaders['Proxy-Authorization'] = proxyAuth
    }

    const tunnelReq = proxyRequestFn({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: connectAuthority,
      headers: connectHeaders,
      agent: false,
    })
    active.connectReq = tunnelReq

    tunnelReq.once('connect', (connectRes, socket, head) => {
      active.rawSocket = socket
      socket.on('error', (socketErr) => {
        finishError(socketErr)
      })
      if (settled) {
        closeConnection()
        return
      }
      if (connectRes.statusCode !== 200) {
        finishError(
          new Error(
            `Proxy CONNECT to ${connectAuthority} via ${redactProxyUrl(proxyUrl.href)} failed (HTTP ${String(connectRes.statusCode ?? 0)} ${connectRes.statusMessage ?? ''})`,
          ),
        )
        return
      }
      if (head.length > 0) {
        socket.unshift(head)
      }
      const tlsSocket = tlsConnect({
        socket,
        ...(isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      })
      active.tlsSocket = tlsSocket
      tlsSocket.on('error', (tlsErr: unknown) => {
        finishError(tlsErr instanceof Error ? tlsErr : new Error(String(tlsErr)))
      })
      const req = httpsRequest(
        {
          host: targetHost,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: buildSingleUseHeaders(headers, targetUrl.host, undefined, false),
          agent: false,
          createConnection: () => tlsSocket,
        },
        handleResponse,
      )
      active.req = req
      req.on('error', (reqErr) => {
        finishError(reqErr)
      })
      req.end()
    })

    tunnelReq.on('error', (err) => {
      finishError(err)
    })
    tunnelReq.end()
  })
}

/**
 * Execute an HTTP(S) `GET`/`HEAD` request through an HTTP(S) proxy with redirect following,
 * `CONNECT` tunneling for HTTPS targets, `AbortSignal` propagation, and streaming Web `Response` output.
 * @param targetUrl - Initial HTTP(S) target URL string.
 * @param proxyUrl - Initial HTTP(S) proxy URL string.
 * @param init - Optional standard `RequestInit` headers, method, and `AbortSignal`.
 * @param resolveNextProxy - Optional callback resolving the proxy URL for redirected hops.
 * @param directFetchImpl - Direct `fetch` implementation used if a redirect hop bypasses proxying.
 * @returns Standard streaming Web `Response`.
 */
export async function fetchViaHttpProxy(
  targetUrl: string,
  proxyUrl: string,
  init: RequestInit = {},
  resolveNextProxy?: (nextUrl: URL) => string | undefined,
  directFetchImpl: ProxyFetchLike = fetch,
): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase()
  const signal = init.signal
  let currentUrl = new URL(targetUrl)
  let currentProxy: string | undefined = proxyUrl
  let currentHeaders = normalizeRequestHeaders(init.headers)

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (currentProxy === undefined) {
      return await directFetchImpl(currentUrl.href, {
        ...init,
        method,
        headers: currentHeaders,
      })
    }

    const { res, close } = await performSingleProxiedRequest(
      currentUrl,
      new URL(currentProxy),
      method,
      currentHeaders,
      signal,
    )
    const status = res.statusCode ?? 502
    const locationHeader = res.headers.location
    if (REDIRECT_STATUSES.has(status) && typeof locationHeader === 'string' && locationHeader !== '') {
      res.resume()
      close()
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (${String(MAX_REDIRECTS)}) while fetching ${targetUrl}`)
      }
      const nextUrl = new URL(locationHeader, currentUrl)
      if (nextUrl.origin !== currentUrl.origin) {
        const sanitized: Record<string, string> = {}
        for (const [key, value] of Object.entries(currentHeaders)) {
          const lower = key.toLowerCase()
          if (lower === 'authorization' || lower === 'cookie') continue
          sanitized[key] = value
        }
        currentHeaders = sanitized
      }
      currentUrl = nextUrl
      currentProxy = resolveNextProxy !== undefined ? resolveNextProxy(nextUrl) : currentProxy
      continue
    }

    const webHeaders = incomingHeadersToWebHeaders(res.headers)
    if (BODY_LESS_STATUSES.has(status) || method === 'HEAD') {
      res.resume()
      close()
      return new Response(null, {
        status,
        statusText: res.statusMessage ?? '',
        headers: webHeaders,
      })
    }

    const bodyStream = incomingMessageToWebStream(res, close, signal)
    return new Response(bodyStream, {
      status,
      statusText: res.statusMessage ?? '',
      headers: webHeaders,
    })
  }

  throw new Error(`Too many redirects while fetching ${targetUrl}`)
}

async function fetchDirectWithHeaderTimeout(
  url: string,
  init: RequestInit | undefined,
  headerTimeoutMs: number,
  directFetchImpl: ProxyFetchLike,
): Promise<Response> {
  const outerSignal = init?.signal
  if (outerSignal?.aborted === true) {
    throw abortReasonToError(outerSignal)
  }

  const probeController = new AbortController()
  const onOuterAbort = (): void => {
    probeController.abort(outerSignal !== null && outerSignal !== undefined ? abortReasonToError(outerSignal) : undefined)
  }
  if (outerSignal !== null && outerSignal !== undefined) {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }

  const headerTimer = setTimeout(() => {
    probeController.abort(new Error(`Direct connection timed out after ${String(headerTimeoutMs)}ms: ${url}`))
  }, headerTimeoutMs)

  try {
    const response = await directFetchImpl(url, {
      ...init,
      signal: probeController.signal,
    })
    // Headers arrived before probe deadline; clear timer so long archive downloads are only bounded by outerSignal.
    clearTimeout(headerTimer)
    return response
  } catch (error) {
    clearTimeout(headerTimer)
    if (outerSignal !== null && outerSignal !== undefined) {
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
    throw error
  }
}

/**
 * Create a proxy-aware `FetchLike` transport for Reins manifest checks and archive downloads.
 *
 * Routing policy:
 * - No proxy / disabled / `NO_PROXY` match -> direct `fetch`.
 * - Explicit proxy (`config.proxy` or `REINS_PROXY`) -> route through the configured proxy.
 * - Auto-discovered proxy (environment or OS system proxy):
 *   - Bare-IP targets (such as the CVM static mirror) try direct first with a bounded header timeout
 *     so local proxies that reject direct-IP requests never break fast domestic downloads, and
 *     automatically fail over through the discovered proxy if direct access is firewalled.
 *   - Hostname targets (such as `github.com`) use the discovered proxy first and fall back to direct
 *     if the proxy itself is unreachable or rejects the request.
 *
 * @param options - Proxy config, env, OS probe, and direct fetch overrides.
 * @returns Standard `FetchLike` function usable by `upgrader.ts`, `cli.ts`, and `supervisor.ts`.
 */
export function createProxyAwareFetch(options: ProxyFetchOptions = {}): ProxyFetchLike {
  const directFetchImpl = options.directFetchImpl ?? fetch
  const directIpProbeTimeoutMs = options.directIpProbeTimeoutMs ?? DEFAULT_DIRECT_IP_PROBE_TIMEOUT_MS
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env

  // Probe OS system proxy at most once per created fetch instance (typically one update check or CLI call).
  let osProbed = options.osProxy !== undefined
  let cachedOsProxy: OsProxySettings | undefined = options.osProxy
  const getOsProxy = (): OsProxySettings | undefined => {
    if (!osProbed) {
      osProbed = true
      cachedOsProxy = (options.probeOsProxy ?? detectOsSystemProxy)(platform)
    }
    return cachedOsProxy
  }

  const resolveFor = (url: string | URL): ResolvedProxyDecision =>
    resolveProxyForUrl(url, {
      configProxy: options.configProxy,
      proxyOverride: options.proxyOverride,
      env,
      platform,
      probeOsProxy: getOsProxy,
    })

  return async (url: string, init?: RequestInit): Promise<Response> => {
    const parsedUrl = new URL(url)
    const decision = resolveFor(parsedUrl)
    const outerSignal = init?.signal

    if (decision.proxyUrl === undefined) {
      options.onRoute?.({ url, mode: 'direct' })
      return await directFetchImpl(url, init)
    }

    const resolveNext = (nextUrl: URL): string | undefined => resolveFor(nextUrl).proxyUrl
    const bareHost = stripIpv6Brackets(parsedUrl.hostname)
    const isBareIp = isIP(bareHost) !== 0

    // Explicit config/REINS_PROXY always honors the user's chosen proxy directly.
    if (decision.origin === 'config') {
      options.onRoute?.({ url, mode: 'proxy', proxyUrl: redactProxyUrl(decision.proxyUrl) })
      return await fetchViaHttpProxy(url, decision.proxyUrl, init, resolveNext, directFetchImpl)
    }

    // Auto-discovered proxy + bare-IP target (e.g. CVM): direct first, proxy failover if direct fails/times out.
    if (isBareIp) {
      try {
        options.onRoute?.({ url, mode: 'direct' })
        return await fetchDirectWithHeaderTimeout(url, init, directIpProbeTimeoutMs, directFetchImpl)
      } catch (directErr) {
        if (outerSignal?.aborted === true) throw directErr
        const reason = directErr instanceof Error ? directErr.message : String(directErr)
        options.onRoute?.({ url, mode: 'proxy', proxyUrl: redactProxyUrl(decision.proxyUrl), reason })
        return await fetchViaHttpProxy(url, decision.proxyUrl, init, resolveNext, directFetchImpl)
      }
    }

    // Auto-discovered proxy + hostname target (e.g. GitHub): proxy first, direct failover on proxy error/rejection.
    try {
      options.onRoute?.({ url, mode: 'proxy', proxyUrl: redactProxyUrl(decision.proxyUrl) })
      const proxiedRes = await fetchViaHttpProxy(url, decision.proxyUrl, init, resolveNext, directFetchImpl)
      if (!PROXY_FALLBACK_STATUSES.has(proxiedRes.status) || outerSignal?.aborted === true) {
        return proxiedRes
      }
      await proxiedRes.body?.cancel().catch((cancelErr: unknown) => {
        // Best-effort drain before falling back to direct fetch.
        void cancelErr
      })
      options.onRoute?.({ url, mode: 'direct', reason: `proxy returned HTTP ${String(proxiedRes.status)}` })
      return await directFetchImpl(url, init)
    } catch (proxyErr) {
      if (outerSignal?.aborted === true) throw proxyErr
      const reason = proxyErr instanceof Error ? proxyErr.message : String(proxyErr)
      options.onRoute?.({ url, mode: 'direct', reason })
      return await directFetchImpl(url, init)
    }
  }
}
