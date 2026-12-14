/**
 * Background post-generation Office preview prewarmer (`office-prewarm`).
 *
 * Listens for newly generated or modified Office artifacts (`.pptx`, `.ppt`, `.docx`, `.doc`)
 * from `artifact-snapshots/recorded` and `tools/result`, debounces rapid writes per
 * `(sessionId, absolutePath)`, and enqueues a `priority: 'background'` render through
 * `ctx.officeKit` so opening the document preview hits warm memory or disk cache.
 */
import { extname, isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-office-kit'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from './artifact-snapshots.ts'

/** Stable Loader identity. */
export const name = 'office-prewarm'

/** Default lowercase Office extensions prewarmed into PDF preview cache. */
export const DEFAULT_PREWARM_EXTENSIONS: readonly string[] = ['.pptx', '.ppt', '.docx', '.doc']

/** Validated configuration for {@link apply}. */
export interface OfficePrewarmConfig {
  /** Debounce delay in milliseconds before submitting a background preview conversion. */
  debounceMs: number
  /** Lowercase dot-prefixed extensions eligible for background PDF prewarming. */
  extensions: string[]
}

/** Schemastery schema for {@link OfficePrewarmConfig}. */
export const Config: z<Partial<OfficePrewarmConfig>, OfficePrewarmConfig> = z.object({
  debounceMs: z.natural().min(0).max(60_000).default(300),
  extensions: z.array(z.string().min(2)).default([...DEFAULT_PREWARM_EXTENSIONS]),
})

/** One workspace-scoped Office file eligible for background prewarming. */
export interface OfficePrewarmTarget {
  readonly sessionId: SessionId
  readonly workspaceRoot: string
  readonly absolutePath: string
}

/** Callback that triggers one background Office preview conversion. */
export type OfficePrewarmRunner = (
  scope: WorkspaceFileScope,
  path: string,
  signal: AbortSignal,
) => Promise<unknown>

const TOOL_PATH_KEYS: readonly string[] = [
  'path',
  'file_path',
  'filePath',
  'outputPath',
  'output_path',
  'target',
  'targetPath',
  'destination',
]

function normalizeExtension(ext: string): string {
  const lower = ext.trim().toLowerCase()
  return lower.startsWith('.') ? lower : `.${lower}`
}

/**
 * Extract candidate Office file paths from a tool's structured JSON input.
 * @param input - Tool call input value.
 * @param extensions - Allowed lowercase dot-prefixed extensions.
 * @returns Deduplicated candidate paths matching `extensions`.
 */
export function extractOfficePathsFromToolInput(
  input: unknown,
  extensions: ReadonlySet<string>,
): string[] {
  if (typeof input !== 'object' || input === null) return []
  const record = input as Record<string, unknown>
  const found = new Set<string>()
  const inspectValue = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0 && extensions.has(extname(trimmed).toLowerCase())) {
        found.add(trimmed)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          inspectValue(item)
        } else if (typeof item === 'object' && item !== null && 'path' in item) {
          inspectValue((item as { readonly path?: unknown }).path)
        }
      }
    }
  }
  for (const key of TOOL_PATH_KEYS) {
    if (Object.hasOwn(record, key)) inspectValue(record[key])
  }
  if (Object.hasOwn(record, 'files')) inspectValue(record.files)
  if (Object.hasOwn(record, 'paths')) inspectValue(record.paths)
  return [...found]
}

function eligibleSessionRoot(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Debounced per-`(sessionId, absolutePath)` scheduler for background Office PDF prewarming.
 * Cancels superseded tasks on rewrite, session disposal, and coordinator disposal, and contains all failures.
 */
export class OfficePrewarmCoordinator {
  private readonly extensions: ReadonlySet<string>
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly controllers = new Map<string, AbortController>()
  private disposed = false

  /**
   * @param debounceMs - Debounce window before starting a background conversion.
   * @param extensions - Eligible Office extensions.
   * @param run - Background conversion invoker; failures are contained and reported to `onDebug`.
   * @param onDebug - Optional diagnostic sink for suppressed prewarm failures.
   */
  constructor(
    private readonly debounceMs: number,
    extensions: readonly string[],
    private readonly run: OfficePrewarmRunner,
    private readonly onDebug: (message: string) => void = () => {},
  ) {
    this.extensions = new Set(extensions.map(normalizeExtension))
  }

  /**
   * Check whether a file path matches the configured prewarm extensions.
   * @param filePath - File path or filename to test.
   * @returns `true` when the extension is eligible for background prewarming.
   */
  isEligiblePath(filePath: string): boolean {
    return this.extensions.has(extname(filePath).toLowerCase())
  }

  /**
   * Schedule or reschedule background prewarming for one Office file.
   * Rapid writes reset the debounce timer and abort any superseded in-flight render for the same path.
   * @param target - Session scope and absolute path to prewarm.
   */
  schedule(target: OfficePrewarmTarget): void {
    if (this.disposed || !this.isEligiblePath(target.absolutePath)) return
    const key = `${target.sessionId}\0${target.absolutePath}`

    const existingTimer = this.timers.get(key)
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer)
      this.timers.delete(key)
    }

    const existingController = this.controllers.get(key)
    if (existingController !== undefined) {
      this.controllers.delete(key)
      existingController.abort()
    }

    const trigger = (): void => {
      this.timers.delete(key)
      if (this.disposed) return
      const controller = new AbortController()
      this.controllers.set(key, controller)
      const scope: WorkspaceFileScope = {
        sessionId: target.sessionId,
        workspaceRoot: target.workspaceRoot,
      }
      void this.run(scope, target.absolutePath, controller.signal)
        .catch((error: unknown) => {
          if (controller.signal.aborted || this.disposed) return
          const detail = error instanceof Error ? error.message : String(error)
          this.onDebug(`office-prewarm: skipped ${target.absolutePath}: ${detail}`)
        })
        .finally(() => {
          if (this.controllers.get(key) === controller) {
            this.controllers.delete(key)
          }
        })
    }

    const timer = setTimeout(trigger, this.debounceMs)
    timer.unref()
    this.timers.set(key, timer)
  }

  /**
   * Cancel all pending timers and abort all in-flight background conversions for one Session.
   * @param sessionId - Disposed Session identifier.
   */
  cancelSession(sessionId: SessionId): void {
    const prefix = `${sessionId}\0`
    for (const [key, timer] of this.timers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.timers.delete(key)
      }
    }
    for (const [key, controller] of this.controllers) {
      if (key.startsWith(prefix)) {
        this.controllers.delete(key)
        controller.abort()
      }
    }
  }

  /**
   * Cancel every pending timer and abort every active prewarm conversion.
   */
  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
  }
}

/**
 * Cordis plugin that silently prewarms newly produced Office files through `ctx.officeKit`.
 * @param ctx - Host context optionally carrying `officeKit`, `artifactSnapshots`, `workingDirectory`, and `tools`.
 * @param config - Validated debounce delay and target extension list.
 */
export function apply(ctx: Context, config: OfficePrewarmConfig): void {
  const extensions = new Set(config.extensions.map(normalizeExtension))
  const coordinator = new OfficePrewarmCoordinator(
    config.debounceMs,
    config.extensions,
    async (scope, path, signal) => {
      const officeKit = ctx.get('officeKit')
      if (officeKit === undefined) return
      await officeKit.render(scope, path, 'background', signal)
    },
    (message) => { ctx.logger.debug(message) },
  )

  ctx.on('artifact-snapshots/recorded', (revision, workspaceRoot) => {
    if (revision.source === 'pre-edit' || revision.source === 'pre-restore-backup') return
    coordinator.schedule({
      sessionId: revision.sessionId,
      workspaceRoot,
      absolutePath: revision.absolutePath,
    })
  })

  ctx.on('tools/result', (exec, result) => {
    if (result.isError) return
    const session = exec.agent?.session
    if (session === undefined) return
    const baseRoot = eligibleSessionRoot(session)
    if (baseRoot === undefined) return
    const workspaceRoot = ctx.get('workingDirectory')?.get(session) ?? baseRoot
    for (const candidate of extractOfficePathsFromToolInput(exec.arguments, extensions)) {
      const absolutePath = isAbsolute(candidate) ? candidate : resolve(workspaceRoot, candidate)
      coordinator.schedule({
        sessionId: session.id,
        workspaceRoot,
        absolutePath,
      })
    }
  })

  ctx.on('session/disposed', (session) => {
    coordinator.cancelSession(session.id)
  })

  ctx.effect(() => () => {
    coordinator.dispose()
  })
}
