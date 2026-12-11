/**
 * Scoped approval prefix rules (`ctx.approvalRules`) and read-only security overview routes.
 * Intercepts `'approval/request'` ahead of interactive UI answerers while preserving
 * `ApprovalService`'s `'never'` policy gate and full `approval/asked` + `approval/decided` audit trail.
 * @module @deepseek-ai/dsh-user-approval/rules
 */

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome, ApprovalRequestEvent } from './types.ts'
import {
  assessCommandPrefix,
  matchesCommandPrefix,
  validateCommandPrefixPattern,
} from './command-prefix.ts'

export {
  assessCommandPrefix,
  extractSafeCommandPrefix,
  matchesCommandPrefix,
  validateCommandPrefixPattern,
  type CommandPrefixAssessment,
  type SafeCommandPrefix,
} from './command-prefix.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Scoped approval prefix rule store and waterfall matcher. */
    approvalRules: ApprovalRulesService
  }
}

/** Rule lifetime scope: current session (in-memory) or workspace (persisted). */
export type ApprovalRuleScope = 'session' | 'workspace'

/** How a rule matches an approval request. */
export type ApprovalRuleMatchKind = 'command-prefix' | 'tool-exact'

/** Sandbox elevation ceiling allowed by a remembered rule. */
export type ApprovalSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Persisted or session-scoped approval allowlist rule. */
export interface ApprovalRule {
  /** Stable unique identifier. */
  readonly id: string
  /** Scope lifetime (`session` or `workspace`). */
  readonly scope: ApprovalRuleScope
  /** Owning session id when `scope === 'session'`. */
  readonly sessionId?: string
  /** Canonical workspace root when `scope === 'workspace'`. */
  readonly workspaceRoot?: string
  /** Tool name bound to this rule (e.g. `"bash"`). */
  readonly toolName: string
  /** Matching strategy (`command-prefix` or `tool-exact`). */
  readonly matchKind: ApprovalRuleMatchKind
  /** Validated safe pattern (e.g. `"python3"`, `"git status"`). */
  readonly pattern: string
  /** Highest sandbox escalation mode permitted without re-prompting. */
  readonly maxSandboxMode?: ApprovalSandboxMode
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
  /** Number of approvals satisfied by this rule. */
  readonly hitCount: number
  /** Last match timestamp (epoch ms). */
  readonly lastHitAt?: number
}

/** Input accepted when creating a new approval rule. */
export interface AddApprovalRuleInput {
  /** Target rule lifetime (`session` or `workspace`). */
  readonly scope: ApprovalRuleScope
  /** Owning session id (required for `session` scope). */
  readonly sessionId?: string
  /** Owning workspace directory (required for `workspace` scope). */
  readonly workspaceRoot?: string
  /** Tool name bound to the rule. */
  readonly toolName: string
  /** Rule matcher kind (`command-prefix` or `tool-exact`). */
  readonly matchKind: ApprovalRuleMatchKind
  /** Prefix pattern or exact tool pattern. */
  readonly pattern: string
  /** Highest sandbox elevation level permitted by this rule. */
  readonly maxSandboxMode?: ApprovalSandboxMode
}

/** Inspection summary exposed to interactive approval cards for one live request. */
export interface PendingApprovalInspection {
  /** Whether the request may safely offer "Remember" actions. */
  readonly canRemember: boolean
  /** Whether workspace-scoped persistence is available for this request. */
  readonly scopeWorkspaceAvailable: boolean
  /** Canonical workspace root when available. */
  readonly workspaceRoot?: string
  /** Owning session id. */
  readonly sessionId: string
  /** Tool name requesting approval. */
  readonly toolName: string
  /** Suggested matcher kind when `canRemember === true`. */
  readonly matchKind?: ApprovalRuleMatchKind
  /** Validated prefix pattern when `canRemember === true`. */
  readonly pattern?: string
  /** Concise human-readable label for the button (e.g. `"python3"`). */
  readonly displayLabel?: string
  /** Sandbox elevation mode requested by this tool call, if any. */
  readonly maxSandboxMode?: ApprovalSandboxMode
  /** Diagnostic explanation when `canRemember === false`. */
  readonly blockedReason?: string
}

/** Aggregated security snapshot served by `GET /api/security.overview`. */
export interface SecurityOverviewSnapshot {
  /** Effective deployment sandbox defaults, when `sandboxPolicy` is mounted. */
  readonly sandbox: {
    readonly available: boolean
    readonly defaultMode?: ApprovalSandboxMode
    readonly workspaceRoot?: string
    readonly additionalWritableRoots: readonly string[]
  }
  /** Active approval allowlist rules across workspaces and live sessions. */
  readonly rules: readonly ApprovalRule[]
  /** Outbound network proxy summary, when `networkProxy` is mounted. */
  readonly network: {
    readonly available: boolean
    readonly mode?: string
    readonly activeNodeName?: string
    readonly subscriptionCount: number
    readonly nodeCount: number
  }
}

/** Validation error thrown when an approval rule input violates safety invariants. */
export class ApprovalRuleInputError extends Error {
  /**
   * @param message - human-readable validation failure reason.
   */
  constructor(message: string) {
    super(message)
    this.name = 'ApprovalRuleInputError'
  }
}

/** Plugin configuration for {@link ApprovalRulesService}. */
export interface ApprovalRulesConfig {
  /** Directory storing persisted workspace rules (`approval-rules.json`); omitted keeps workspace rules in-memory. */
  readonly storageDir?: string
  /** Maximum workspace rules retained per workspace root. */
  readonly maxWorkspaceRules?: number
  /** Maximum session rules retained per live session. */
  readonly maxSessionRules?: number
}

const SANDBOX_RANK: Readonly<Record<ApprovalSandboxMode, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

const COMMAND_TOOL_NAMES = new Set<string>(['bash', 'shell', 'terminal_send', 'exec', 'run_command'])

const PERSISTED_VERSION = 1

interface PersistedRulesFile {
  readonly version: number
  readonly workspaces: Record<string, ApprovalRule[]>
}

interface WorkingDirectoryLike {
  get(session: Session): string | undefined
}

interface SandboxPolicyLike {
  readonly defaultMode?: ApprovalSandboxMode
  readonly workspaceRoot?: string
  readonly additionalWritableRoots?: readonly string[]
}

interface NetworkProxyLike {
  status(): Promise<{
    readonly mode?: string
    readonly activeNode?: { readonly name?: string } | null
    readonly subscriptions?: { readonly nodeCount?: number }[]
  }>
}

interface OptionalServiceLookup {
  get(name: string): unknown
  inject(deps: readonly string[], callback: (scope: Context) => void): unknown
}

function getOptionalService(ctx: Context, name: string): unknown {
  const lookup = ctx as OptionalServiceLookup
  return lookup.get(name)
}

interface ConnectionFetchLike {
  readonly fetch: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response> | Response
    }): () => void
  }
}

function isSandboxMode(value: unknown): value is ApprovalSandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function canonicalizeWorkspaceRoot(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new ApprovalRuleInputError('workspaceRoot must be an absolute path without NUL bytes')
  }
  const resolved = resolve(trimmed)
  try {
    return realpathSync(resolved)
  } catch (error: unknown) {
    // Non-existent or virtual workspace roots fall back to normalized absolute path.
    void error
    return resolved
  }
}

function sandboxWithinCeiling(
  requested: ApprovalSandboxMode | undefined,
  maxAllowed: ApprovalSandboxMode | undefined,
): boolean {
  if (requested === undefined) return true
  const ceiling = maxAllowed ?? 'workspace-write'
  return SANDBOX_RANK[requested] <= SANDBOX_RANK[ceiling]
}

interface ExtractedCallContext {
  readonly command?: string
  readonly requestedSandbox?: ApprovalSandboxMode
}

function parseToolCallArguments(toolName: string, rawArgs: string | undefined): ExtractedCallContext {
  if (rawArgs === undefined) return {}
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>
    const rawCommand = toolName === 'terminal_send' ? parsed.text : parsed.command
    const command = typeof rawCommand === 'string' && rawCommand.trim().length > 0 ? rawCommand : undefined
    const requestedSandbox = isSandboxMode(parsed.sandbox_permissions) ? parsed.sandbox_permissions : undefined
    return {
      ...(command === undefined ? {} : { command }),
      ...(requestedSandbox === undefined ? {} : { requestedSandbox }),
    }
  } catch (error: unknown) {
    // Malformed JSON arguments never qualify for auto-approval.
    void error
    return {}
  }
}

/**
 * Pure scoped rule store managing session-memory and persisted workspace approval rules.
 */
export class ApprovalRulesEngine {
  private readonly storageFile: string | undefined
  private readonly maxWorkspaceRules: number
  private readonly maxSessionRules: number
  private readonly sessionRules = new Map<string, ApprovalRule[]>()
  private readonly workspaceRules = new Map<string, ApprovalRule[]>()
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private writeQueue: Promise<void> = Promise.resolve()

  /**
   * @param options - storage directory and rule caps.
   */
  constructor(options: ApprovalRulesConfig = {}) {
    this.storageFile = options.storageDir !== undefined && options.storageDir.trim().length > 0
      ? join(resolve(options.storageDir), 'approval-rules.json')
      : undefined
    this.maxWorkspaceRules = options.maxWorkspaceRules ?? 50
    this.maxSessionRules = options.maxSessionRules ?? 50
  }

  /**
   * Load persisted workspace rules from disk once; missing or unreadable files start empty.
   */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise !== undefined) return this.loadPromise
    this.loadPromise = this.loadFromDisk()
    try {
      await this.loadPromise
    } finally {
      this.loaded = true
      this.loadPromise = undefined
    }
  }

  private async loadFromDisk(): Promise<void> {
    if (this.storageFile === undefined) return
    let text: string
    try {
      text = await readFile(this.storageFile, 'utf8')
    } catch (error: unknown) {
      // Missing file on first launch starts with an empty workspace allowlist.
      void error
      return
    }
    try {
      const parsed = JSON.parse(text) as { readonly workspaces?: unknown }
      if (parsed.workspaces === undefined || parsed.workspaces === null || typeof parsed.workspaces !== 'object') return
      for (const [root, items] of Object.entries(parsed.workspaces as Record<string, unknown>)) {
        if (!Array.isArray(items)) continue
        const valid: ApprovalRule[] = []
        for (const item of items) {
          const rule = this.sanitizePersistedRule(item, root)
          if (rule !== undefined) valid.push(rule)
        }
        if (valid.length > 0) this.workspaceRules.set(root, valid.slice(0, this.maxWorkspaceRules))
      }
    } catch (error: unknown) {
      // Corrupted JSON file fails closed by starting with an empty rule set.
      void error
    }
  }

  private sanitizePersistedRule(raw: unknown, fallbackRoot: string): ApprovalRule | undefined {
    if (raw === null || typeof raw !== 'object') return undefined
    const candidate = raw as Record<string, unknown>
    if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return undefined
    if (typeof candidate.toolName !== 'string' || candidate.toolName.trim().length === 0) return undefined
    if (candidate.matchKind !== 'command-prefix' && candidate.matchKind !== 'tool-exact') return undefined
    if (typeof candidate.pattern !== 'string') return undefined
    let normalizedPattern: string
    if (candidate.matchKind === 'command-prefix') {
      const checked = validateCommandPrefixPattern(candidate.pattern)
      if (checked === undefined) return undefined
      normalizedPattern = checked
    } else {
      if (COMMAND_TOOL_NAMES.has(candidate.toolName.toLowerCase())) return undefined
      normalizedPattern = candidate.pattern.trim()
      if (normalizedPattern.length === 0) return undefined
    }
    const maxSandboxMode = isSandboxMode(candidate.maxSandboxMode) ? candidate.maxSandboxMode : 'workspace-write'
    const createdAt = typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt) ? candidate.createdAt : Date.now()
    const hitCount = typeof candidate.hitCount === 'number' && Number.isFinite(candidate.hitCount) && candidate.hitCount >= 0
      ? Math.floor(candidate.hitCount)
      : 0
    const lastHitAt = typeof candidate.lastHitAt === 'number' && Number.isFinite(candidate.lastHitAt) ? candidate.lastHitAt : undefined
    return {
      id: candidate.id,
      scope: 'workspace',
      workspaceRoot: typeof candidate.workspaceRoot === 'string' && isAbsolute(candidate.workspaceRoot) ? candidate.workspaceRoot : fallbackRoot,
      toolName: candidate.toolName.trim(),
      matchKind: candidate.matchKind,
      pattern: normalizedPattern,
      maxSandboxMode,
      createdAt,
      hitCount,
      ...(lastHitAt === undefined ? {} : { lastHitAt }),
    }
  }

  private persistWorkspaceRules(): Promise<void> {
    if (this.storageFile === undefined) return Promise.resolve()
    const targetFile = this.storageFile
    const payload: PersistedRulesFile = {
      version: PERSISTED_VERSION,
      workspaces: Object.fromEntries(this.workspaceRules.entries()),
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`
    const run = async (): Promise<void> => {
      await mkdir(dirname(targetFile), { recursive: true })
      const tmp = `${targetFile}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(tmp, serialized, 'utf8')
        await rename(tmp, targetFile)
      } catch (error) {
        await rm(tmp, { force: true }).catch((rmError: unknown) => {
          // Best-effort temp cleanup after failed atomic write.
          void rmError
        })
        throw error
      }
    }
    this.writeQueue = this.writeQueue.then(run, run)
    return this.writeQueue
  }

  /**
   * List rules, optionally filtered by `sessionId` and/or `workspaceRoot`.
   * @param filter - optional session or workspace filter.
   * @returns sorted snapshot of matching rules (newest first).
   */
  async listRules(filter: { readonly sessionId?: string; readonly workspaceRoot?: string } = {}): Promise<readonly ApprovalRule[]> {
    await this.ensureLoaded()
    const out: ApprovalRule[] = []
    if (filter.sessionId !== undefined) {
      out.push(...(this.sessionRules.get(filter.sessionId) ?? []))
    } else if (filter.workspaceRoot === undefined) {
      for (const list of this.sessionRules.values()) out.push(...list)
    }
    if (filter.workspaceRoot !== undefined) {
      const key = canonicalizeWorkspaceRoot(filter.workspaceRoot)
      out.push(...(this.workspaceRules.get(key) ?? []))
    } else if (filter.sessionId === undefined) {
      for (const list of this.workspaceRules.values()) out.push(...list)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Validate and add a new session or workspace approval rule. Deduplicates identical
   * `(scope, owner, toolName, matchKind, pattern)` entries by updating `maxSandboxMode`.
   * @param input - candidate rule specification.
   * @returns the created or updated {@link ApprovalRule}.
   * @throws {@link ApprovalRuleInputError} when any safety or scope validation fails.
   */
  async addRule(input: AddApprovalRuleInput): Promise<ApprovalRule> {
    await this.ensureLoaded()
    const toolName = input.toolName.trim()
    if (toolName.length === 0) throw new ApprovalRuleInputError('toolName must be non-empty')
    const rawScope: string = input.scope
    if (rawScope !== 'session' && rawScope !== 'workspace') {
      throw new ApprovalRuleInputError('scope must be "session" or "workspace"')
    }
    const rawMatchKind: string = input.matchKind
    if (rawMatchKind !== 'command-prefix' && rawMatchKind !== 'tool-exact') {
      throw new ApprovalRuleInputError('matchKind must be "command-prefix" or "tool-exact"')
    }

    let normalizedPattern: string
    if (input.matchKind === 'command-prefix') {
      const checked = validateCommandPrefixPattern(input.pattern)
      if (checked === undefined) {
        throw new ApprovalRuleInputError(`unsafe or invalid command prefix pattern: "${input.pattern}"`)
      }
      normalizedPattern = checked
    } else {
      if (COMMAND_TOOL_NAMES.has(toolName.toLowerCase())) {
        throw new ApprovalRuleInputError(`tool-exact rules are forbidden for shell tool "${toolName}"`)
      }
      normalizedPattern = input.pattern.trim()
      if (normalizedPattern.length === 0) {
        throw new ApprovalRuleInputError('pattern must be non-empty')
      }
    }

    const maxSandboxMode: ApprovalSandboxMode = input.maxSandboxMode !== undefined
      ? (isSandboxMode(input.maxSandboxMode) ? input.maxSandboxMode : (() => { throw new ApprovalRuleInputError('invalid maxSandboxMode') })())
      : 'workspace-write'

    if (input.scope === 'session') {
      const sessionId = input.sessionId?.trim() ?? ''
      if (sessionId.length === 0) throw new ApprovalRuleInputError('sessionId is required for session rules')
      const list = [...(this.sessionRules.get(sessionId) ?? [])]
      const existingIndex = list.findIndex(
        item => item.toolName === toolName && item.matchKind === input.matchKind && item.pattern === normalizedPattern,
      )
      const existing = existingIndex >= 0 ? list[existingIndex] : undefined
      if (existing !== undefined) {
        const currentMax = existing.maxSandboxMode ?? 'workspace-write'
        const updated: ApprovalRule = {
          ...existing,
          maxSandboxMode: SANDBOX_RANK[maxSandboxMode] > SANDBOX_RANK[currentMax]
            ? maxSandboxMode
            : currentMax,
        }
        list[existingIndex] = updated
        this.sessionRules.set(sessionId, list)
        return updated
      }
      if (list.length >= this.maxSessionRules) {
        throw new ApprovalRuleInputError(`session rule limit (${this.maxSessionRules}) reached`)
      }
      const created: ApprovalRule = {
        id: `apr_${randomUUID().slice(0, 12)}`,
        scope: 'session',
        sessionId,
        toolName,
        matchKind: input.matchKind,
        pattern: normalizedPattern,
        maxSandboxMode,
        createdAt: Date.now(),
        hitCount: 0,
      }
      list.unshift(created)
      this.sessionRules.set(sessionId, list)
      return created
    }

    if (input.workspaceRoot === undefined) {
      throw new ApprovalRuleInputError('workspaceRoot is required for workspace rules')
    }
    const workspaceRoot = canonicalizeWorkspaceRoot(input.workspaceRoot)
    const list = [...(this.workspaceRules.get(workspaceRoot) ?? [])]
    const existingIndex = list.findIndex(
      item => item.toolName === toolName && item.matchKind === input.matchKind && item.pattern === normalizedPattern,
    )
    const existing = existingIndex >= 0 ? list[existingIndex] : undefined
    if (existing !== undefined) {
      const currentMax = existing.maxSandboxMode ?? 'workspace-write'
      const updated: ApprovalRule = {
        ...existing,
        maxSandboxMode: SANDBOX_RANK[maxSandboxMode] > SANDBOX_RANK[currentMax]
          ? maxSandboxMode
          : currentMax,
      }
      list[existingIndex] = updated
      this.workspaceRules.set(workspaceRoot, list)
      await this.persistWorkspaceRules()
      return updated
    }
    if (list.length >= this.maxWorkspaceRules) {
      throw new ApprovalRuleInputError(`workspace rule limit (${this.maxWorkspaceRules}) reached`)
    }
    const created: ApprovalRule = {
      id: `apr_${randomUUID().slice(0, 12)}`,
      scope: 'workspace',
      workspaceRoot,
      toolName,
      matchKind: input.matchKind,
      pattern: normalizedPattern,
      maxSandboxMode,
      createdAt: Date.now(),
      hitCount: 0,
    }
    list.unshift(created)
    this.workspaceRules.set(workspaceRoot, list)
    await this.persistWorkspaceRules()
    return created
  }

  /**
   * Remove one rule by id across both session and workspace scopes.
   * @param id - rule identifier to remove.
   * @returns `true` if a matching rule was removed.
   */
  async removeRule(id: string): Promise<boolean> {
    await this.ensureLoaded()
    for (const [sessionId, list] of this.sessionRules.entries()) {
      const next = list.filter(item => item.id !== id)
      if (next.length !== list.length) {
        if (next.length === 0) this.sessionRules.delete(sessionId)
        else this.sessionRules.set(sessionId, next)
        return true
      }
    }
    for (const [root, list] of this.workspaceRules.entries()) {
      const next = list.filter(item => item.id !== id)
      if (next.length !== list.length) {
        if (next.length === 0) this.workspaceRules.delete(root)
        else this.workspaceRules.set(root, next)
        await this.persistWorkspaceRules()
        return true
      }
    }
    return false
  }

  /**
   * Clear rules for a specific scope (`session`, `workspace`, or `all`).
   * @param options - scope and optional owner filters.
   * @returns total number of rules removed.
   */
  async clearRules(options: {
    readonly scope?: ApprovalRuleScope | 'all'
    readonly sessionId?: string
    readonly workspaceRoot?: string
  } = {}): Promise<number> {
    await this.ensureLoaded()
    const scope = options.scope ?? 'all'
    let removed = 0
    let workspaceMutated = false

    if (scope === 'session' || scope === 'all') {
      if (options.sessionId !== undefined) {
        const list = this.sessionRules.get(options.sessionId)
        if (list !== undefined) {
          removed += list.length
          this.sessionRules.delete(options.sessionId)
        }
      } else {
        for (const list of this.sessionRules.values()) removed += list.length
        this.sessionRules.clear()
      }
    }

    if (scope === 'workspace' || scope === 'all') {
      if (options.workspaceRoot !== undefined) {
        const key = canonicalizeWorkspaceRoot(options.workspaceRoot)
        const list = this.workspaceRules.get(key)
        if (list !== undefined) {
          removed += list.length
          this.workspaceRules.delete(key)
          workspaceMutated = true
        }
      } else {
        for (const list of this.workspaceRules.values()) removed += list.length
        if (this.workspaceRules.size > 0) {
          this.workspaceRules.clear()
          workspaceMutated = true
        }
      }
    }

    if (workspaceMutated) await this.persistWorkspaceRules()
    return removed
  }

  /**
   * Attempt to match one live approval request against session rules first, then workspace rules.
   * Increments `hitCount` and `lastHitAt` when a rule matches.
   * @param query - live request identity, command, and requested sandbox elevation.
   * @returns the matched {@link ApprovalRule}, or `undefined` when no rule permits auto-approval.
   */
  async matchRequest(query: {
    readonly sessionId: string
    readonly workspaceRoot?: string
    readonly toolName: string
    readonly command?: string
    readonly requestedSandbox?: ApprovalSandboxMode
  }): Promise<ApprovalRule | undefined> {
    await this.ensureLoaded()
    const matches = (rule: ApprovalRule): boolean => {
      if (rule.toolName !== query.toolName) return false
      if (!sandboxWithinCeiling(query.requestedSandbox, rule.maxSandboxMode)) return false
      switch (rule.matchKind) {
        case 'command-prefix':
          return query.command !== undefined && matchesCommandPrefix(query.command, rule.pattern)
        case 'tool-exact':
          return !COMMAND_TOOL_NAMES.has(query.toolName.toLowerCase()) && rule.pattern === query.toolName
      }
    }

    const sessionList = this.sessionRules.get(query.sessionId)
    if (sessionList !== undefined) {
      const idx = sessionList.findIndex(matches)
      const matchedRule = idx >= 0 ? sessionList[idx] : undefined
      if (matchedRule !== undefined) {
        const hit: ApprovalRule = {
          ...matchedRule,
          hitCount: matchedRule.hitCount + 1,
          lastHitAt: Date.now(),
        }
        const next = [...sessionList]
        next[idx] = hit
        this.sessionRules.set(query.sessionId, next)
        return hit
      }
    }

    if (query.workspaceRoot !== undefined) {
      let key: string
      try {
        key = canonicalizeWorkspaceRoot(query.workspaceRoot)
      } catch (error: unknown) {
        // Invalid workspace path cannot match persisted workspace rules.
        void error
        return undefined
      }
      const wsList = this.workspaceRules.get(key)
      if (wsList !== undefined) {
        const idx = wsList.findIndex(matches)
        const matchedRule = idx >= 0 ? wsList[idx] : undefined
        if (matchedRule !== undefined) {
          const hit: ApprovalRule = {
            ...matchedRule,
            hitCount: matchedRule.hitCount + 1,
            lastHitAt: Date.now(),
          }
          const next = [...wsList]
          next[idx] = hit
          this.workspaceRules.set(key, next)
          await this.persistWorkspaceRules()
          return hit
        }
      }
    }

    return undefined
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Cordis plugin mounting `ctx.approvalRules`, registering the prepended `'approval/request'`
 * allowlist waterfall matcher, and serving authenticated approval-rule + security-overview routes.
 */
export class ApprovalRulesService extends Service {
  static Config: z<ApprovalRulesConfig> = z.object({
    storageDir: z.string(),
    maxWorkspaceRules: z.number().min(1).max(200).default(50),
    maxSessionRules: z.number().min(1).max(200).default(50),
  })

  private readonly engine: ApprovalRulesEngine
  private readonly pendingInspections = new Map<string, PendingApprovalInspection>()
  private readonly recentToolCalls = new WeakMap<Session, Map<string, string>>()

  /**
   * @param ctx - Cordis context.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: ApprovalRulesConfig = {}) {
    super(ctx, 'approvalRules')
    this.engine = new ApprovalRulesEngine(config)
  }

  protected [Service.init](): void {
    this.ctx.on('session/event', (session, event) => {
      if (event.type !== 'tool/call') return
      let map = this.recentToolCalls.get(session)
      if (map === undefined) {
        map = new Map()
        this.recentToolCalls.set(session, map)
      }
      map.set(String(event.data.callId), event.data.arguments)
      if (map.size > 64) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
    })
    this.ctx.on('approval/request', (req, next) => this.handleApprovalRequest(req, next), { prepend: true })
    this.registerHttpRoutes()
  }

  /**
   * Inspect a currently pending interactive approval request for the approval UI card.
   * @param sessionId - owning session id.
   * @param callId - optional tool call id.
   * @returns inspection summary, or `undefined` when no matching pending request exists.
   */
  inspectPending(sessionId: string, callId?: string): PendingApprovalInspection | undefined {
    const key = `${sessionId}:${callId ?? ''}`
    return this.pendingInspections.get(key)
  }

  /**
   * List active approval rules across session and workspace scopes.
   * @param filter - optional sessionId or workspaceRoot filter.
   * @returns matching rules sorted newest first.
   */
  listRules(filter?: { readonly sessionId?: string; readonly workspaceRoot?: string }): Promise<readonly ApprovalRule[]> {
    return this.engine.listRules(filter)
  }

  /**
   * Add a validated session or workspace approval rule.
   * @param input - rule specification.
   * @returns created or updated rule.
   */
  addRule(input: AddApprovalRuleInput): Promise<ApprovalRule> {
    return this.engine.addRule(input)
  }

  /**
   * Remove one approval rule by id.
   * @param id - rule identifier.
   * @returns whether a rule was removed.
   */
  removeRule(id: string): Promise<boolean> {
    return this.engine.removeRule(id)
  }

  /**
   * Clear approval rules for one scope or all scopes.
   * @param options - scope and optional owner filters.
   * @returns count of removed rules.
   */
  clearRules(options?: {
    readonly scope?: ApprovalRuleScope | 'all'
    readonly sessionId?: string
    readonly workspaceRoot?: string
  }): Promise<number> {
    return this.engine.clearRules(options)
  }

  /**
   * Build the aggregated security & trust overview snapshot for Settings UI.
   * @returns sandbox defaults, approval rules, and outbound network proxy summary.
   */
  async securityOverview(): Promise<SecurityOverviewSnapshot> {
    const rules = await this.engine.listRules()
    const sandboxPolicy = getOptionalService(this.ctx, 'sandboxPolicy') as SandboxPolicyLike | undefined
    const sandbox = sandboxPolicy === undefined
      ? { available: false, additionalWritableRoots: [] as readonly string[] }
      : {
        available: true,
        ...(sandboxPolicy.defaultMode === undefined ? {} : { defaultMode: sandboxPolicy.defaultMode }),
        ...(sandboxPolicy.workspaceRoot === undefined ? {} : { workspaceRoot: sandboxPolicy.workspaceRoot }),
        additionalWritableRoots: [...(sandboxPolicy.additionalWritableRoots ?? [])],
      }

    const networkProxy = getOptionalService(this.ctx, 'networkProxy') as NetworkProxyLike | undefined
    let network: SecurityOverviewSnapshot['network'] = {
      available: false,
      subscriptionCount: 0,
      nodeCount: 0,
    }
    if (networkProxy !== undefined && typeof networkProxy.status === 'function') {
      try {
        const status = await networkProxy.status()
        const subs = Array.isArray(status.subscriptions) ? status.subscriptions : []
        const nodeCount = subs.reduce(
          (sum: number, item) => sum + (typeof item.nodeCount === 'number' ? item.nodeCount : 0),
          0,
        )
        network = {
          available: true,
          ...(typeof status.mode === 'string' ? { mode: status.mode } : {}),
          ...(typeof status.activeNode?.name === 'string' ? { activeNodeName: status.activeNode.name } : {}),
          subscriptionCount: subs.length,
          nodeCount,
        }
      } catch (error: unknown) {
        // Network proxy unavailability degrades cleanly inside the read-only overview.
        void error
      }
    }

    return { sandbox, rules, network }
  }

  private resolveSessionWorkspaceRoot(session: Session): string | undefined {
    const wd = getOptionalService(this.ctx, 'workingDirectory') as WorkingDirectoryLike | undefined
    const raw = wd?.get(session) ?? session.header.cwd
    if (raw === undefined || !isAbsolute(raw) || raw.includes('\0')) return undefined
    try {
      return canonicalizeWorkspaceRoot(raw)
    } catch (error: unknown) {
      // Unresolvable cwd omits workspace-scoped persistence rather than failing the approval request.
      void error
      return undefined
    }
  }

  private buildInspection(
    sessionId: string,
    workspaceRoot: string | undefined,
    toolName: string,
    callContext: ExtractedCallContext,
  ): PendingApprovalInspection {
    if (callContext.command !== undefined) {
      const assessed = assessCommandPrefix(callContext.command)
      if (!assessed.safe) {
        return {
          canRemember: false,
          scopeWorkspaceAvailable: workspaceRoot !== undefined,
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          sessionId,
          toolName,
          ...(callContext.requestedSandbox === undefined ? {} : { maxSandboxMode: callContext.requestedSandbox }),
          blockedReason: assessed.reason,
        }
      }
      return {
        canRemember: true,
        scopeWorkspaceAvailable: workspaceRoot !== undefined,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        sessionId,
        toolName,
        matchKind: 'command-prefix',
        pattern: assessed.prefix.pattern,
        displayLabel: assessed.prefix.displayLabel,
        ...(callContext.requestedSandbox === undefined ? {} : { maxSandboxMode: callContext.requestedSandbox }),
      }
    }

    return {
      canRemember: false,
      scopeWorkspaceAvailable: workspaceRoot !== undefined,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      sessionId,
      toolName,
      ...(callContext.requestedSandbox === undefined ? {} : { maxSandboxMode: callContext.requestedSandbox }),
      blockedReason: 'no command available to extract a safe prefix',
    }
  }

  private async handleApprovalRequest(
    req: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const session = req.agent.session
    const sessionId = String(session.id)
    const workspaceRoot = this.resolveSessionWorkspaceRoot(session)
    const rawArgs = req.callId === undefined ? undefined : this.recentToolCalls.get(session)?.get(String(req.callId))
    const callContext = parseToolCallArguments(req.toolName, rawArgs)

    const matched = await this.engine.matchRequest({
      sessionId,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      toolName: req.toolName,
      ...(callContext.command === undefined ? {} : { command: callContext.command }),
      ...(callContext.requestedSandbox === undefined ? {} : { requestedSandbox: callContext.requestedSandbox }),
    })
    if (matched !== undefined) {
      return 'allowed-once'
    }

    const inspection = this.buildInspection(sessionId, workspaceRoot, req.toolName, callContext)
    const pendingKey = `${sessionId}:${req.callId ?? ''}`
    this.pendingInspections.set(pendingKey, inspection)
    try {
      return await next()
    } finally {
      this.pendingInspections.delete(pendingKey)
    }
  }

  private registerHttpRoutes(): void {
    const lookup = this.ctx as OptionalServiceLookup
    lookup.inject(['connection'], (scope) => {
      const connection = getOptionalService(scope, 'connection') as ConnectionFetchLike | undefined
      if (connection?.fetch === undefined) return

      scope.effect(() => connection.fetch.register({
        path: '/api/approval.rules/inspect',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const url = new URL(request.url)
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const callId = url.searchParams.get('callId') ?? ''
          if (sessionId.length === 0) return jsonResponse({ error: 'sessionId is required' }, 400)
          const inspection = this.inspectPending(sessionId, callId)
          if (inspection === undefined) {
            return jsonResponse({ canRemember: false, scopeWorkspaceAvailable: false })
          }
          return jsonResponse(inspection)
        },
      }), 'approval-rules: inspect route')

      scope.effect(() => connection.fetch.register({
        path: '/api/approval.rules',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            const url = new URL(request.url)
            const sessionId = url.searchParams.get('sessionId') ?? undefined
            const workspaceRoot = url.searchParams.get('workspaceRoot') ?? undefined
            try {
              const rules = await this.listRules({
                ...(sessionId === undefined ? {} : { sessionId }),
                ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
              })
              return jsonResponse({ rules })
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : 'failed to list approval rules'
              return jsonResponse({ error: message }, 400)
            }
          }

          let body: Record<string, unknown>
          try {
            const parsed: unknown = await request.json()
            body = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
          } catch (error: unknown) {
            // Invalid JSON request body returns HTTP 400.
            void error
            return jsonResponse({ error: 'invalid JSON body' }, 400)
          }

          try {
            const rule = await this.addRule({
              scope: body.scope as ApprovalRuleScope,
              ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
              ...(typeof body.workspaceRoot === 'string' ? { workspaceRoot: body.workspaceRoot } : {}),
              toolName: typeof body.toolName === 'string' ? body.toolName : '',
              matchKind: body.matchKind as ApprovalRuleMatchKind,
              pattern: typeof body.pattern === 'string' ? body.pattern : '',
              ...(isSandboxMode(body.maxSandboxMode) ? { maxSandboxMode: body.maxSandboxMode } : {}),
            })
            return jsonResponse({ rule }, 200)
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'invalid approval rule'
            return jsonResponse({ error: message }, 400)
          }
        },
      }), 'approval-rules: crud route')

      scope.effect(() => connection.fetch.register({
        path: '/api/approval.rules/delete',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body: Record<string, unknown>
          try {
            const parsed: unknown = await request.json()
            body = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
          } catch (error: unknown) {
            // Invalid JSON request body returns HTTP 400.
            void error
            return jsonResponse({ error: 'invalid JSON body' }, 400)
          }

          if (typeof body.id === 'string' && body.id.trim().length > 0) {
            const removed = await this.removeRule(body.id.trim())
            return jsonResponse({ removed: removed ? 1 : 0 })
          }
          const rawScope = body.scope
          const scopeFilter: ApprovalRuleScope | 'all' =
            rawScope === 'session' || rawScope === 'workspace' || rawScope === 'all' ? rawScope : 'all'
          try {
            const removed = await this.clearRules({
              scope: scopeFilter,
              ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
              ...(typeof body.workspaceRoot === 'string' ? { workspaceRoot: body.workspaceRoot } : {}),
            })
            return jsonResponse({ removed })
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'failed to clear approval rules'
            return jsonResponse({ error: message }, 400)
          }
        },
      }), 'approval-rules: delete route')

      scope.effect(() => connection.fetch.register({
        path: '/api/security.overview',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          const overview = await this.securityOverview()
          return jsonResponse(overview)
        },
      }), 'approval-rules: security overview route')
    })
  }
}

export default ApprovalRulesService
