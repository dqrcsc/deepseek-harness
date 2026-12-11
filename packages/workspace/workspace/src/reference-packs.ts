/**
 * Workspace read-only reference directory registry (`ctx.workspaceReferencePacks`)
 * and bounded `systemPrompt.context` index contributor.
 *
 * Reference directories allow knowledge-work workspaces (data analysis, PPT
 * authoring, solution design) to point agents at external read-only libraries
 * (brand templates, metric dictionaries, historical examples) without copying
 * files and without ever widening `sandboxPolicy.additionalWritableRoots`.
 *
 * @module @deepseek-ai/dsh-workspace/reference-packs
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z as zod } from 'zod'
import { realpathNormalize } from './paths.ts'

/** One configured read-only reference directory bound to a Workspace. */
export interface WorkspaceReferencePackEntry {
  readonly id: string
  readonly path: string
  readonly label: string
  readonly description?: string
}

/** Input accepted when updating a Workspace's reference directories. */
export interface WorkspaceReferencePackInput {
  readonly id?: string
  readonly path: string
  readonly label?: string
  readonly description?: string
}

/** Reference directory entry enriched with live readability and shallow listing facts. */
export interface WorkspaceReferencePackStatus extends WorkspaceReferencePackEntry {
  readonly readable: boolean
  readonly entryCount: number
  readonly sampleEntries: readonly string[]
}

/** Validated configuration for {@link WorkspaceReferencePacksService}. */
export interface WorkspaceReferencePacksConfig {
  /** Directory storing the durable `reference-packs.json` index. */
  readonly storageDir: string
  /** Maximum reference directories allowed per workspace; defaults to 10. */
  readonly maxDirsPerWorkspace?: number
  /** Maximum top-level entries indexed per reference directory; defaults to 20. */
  readonly maxEntriesPerDir?: number
  /** Maximum UTF-8 bytes emitted into `<workspace_reference_packs>`; defaults to 4096. */
  readonly maxPromptBytes?: number
}

/** Public Cordis service face for managing read-only Workspace reference packs. */
export interface WorkspaceReferencePacksService {
  /** Read saved reference directories for one workspace path. */
  listForWorkspace(workspacePath: string): readonly WorkspaceReferencePackEntry[]
  /** Inspect saved reference directories with live readability and shallow file samples. */
  inspectForWorkspace(workspacePath: string): Promise<readonly WorkspaceReferencePackStatus[]>
  /** Validate and atomically replace the reference directories for one workspace path. */
  setForWorkspace(
    workspacePath: string,
    entries: readonly WorkspaceReferencePackInput[],
  ): Promise<readonly WorkspaceReferencePackStatus[]>
  /** Render the bounded read-only prompt context section for one workspace path, or empty string. */
  renderPromptSection(workspacePath: string): string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only reference directory registry for Workspaces. */
    workspaceReferencePacks: WorkspaceReferencePacksService
  }
}

const DEFAULT_MAX_DIRS = 10
const DEFAULT_MAX_ENTRIES_PER_DIR = 20
const DEFAULT_MAX_PROMPT_BYTES = 4_096
const MAX_LABEL_CHARS = 80
const MAX_DESCRIPTION_CHARS = 240
const IGNORED_NAMES = new Set(['node_modules', '.git', '.DS_Store', 'Thumbs.db', '__pycache__'])

const storedEntrySchema = zod.object({
  id: zod.string().min(1),
  path: zod.string().min(1),
  label: zod.string().min(1),
  description: zod.string().optional(),
})

const storedStoreSchema = zod.record(zod.string(), zod.array(storedEntrySchema))

/** Typed validation error thrown on malformed workspace reference directory inputs. */
export class WorkspaceReferencePackError extends Error {
  /**
   * @param message - actionable description of the invalid path or limit violation.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceReferencePackError'
  }
}

function normalizeWorkspaceKeySync(workspacePath: string): string {
  const trimmed = workspacePath.trim()
  if (trimmed === '' || !isAbsolute(trimmed) || trimmed.includes('\0')) {
    throw new WorkspaceReferencePackError('Workspace path must be a valid absolute path.')
  }
  const resolvedPath = resolve(trimmed)
  try {
    return realpathSync(resolvedPath)
  } catch (error: unknown) {
    // Missing or moved workspace directory retains its resolved path key.
    void error
    return resolvedPath
  }
}

async function normalizeWorkspaceKeyAsync(workspacePath: string): Promise<string> {
  const resolvedPath = normalizeWorkspaceKeySync(workspacePath)
  try {
    return await realpathNormalize(resolvedPath)
  } catch (error: unknown) {
    // Missing or moved workspace directory retains its resolved path key.
    void error
    return resolvedPath
  }
}

function validateAndNormalizeEntry(raw: WorkspaceReferencePackInput): WorkspaceReferencePackEntry {
  const rawPath = raw.path.trim()
  if (rawPath === '' || !isAbsolute(rawPath) || rawPath.includes('\0')) {
    throw new WorkspaceReferencePackError(`Reference directory path must be an absolute path: "${raw.path}"`)
  }
  const normalizedPath = resolve(rawPath)
  const fallbackLabel = basename(normalizedPath) || normalizedPath
  const label = (raw.label?.trim() || fallbackLabel).slice(0, MAX_LABEL_CHARS)
  const description = raw.description?.trim()
  const id = raw.id?.trim() || `ref-${randomUUID()}`
  return {
    id,
    path: normalizedPath,
    label,
    ...(description !== undefined && description !== ''
      ? { description: description.slice(0, MAX_DESCRIPTION_CHARS) }
      : {}),
  }
}

function inspectDirectorySync(
  dirPath: string,
  maxEntries: number,
): { readonly readable: boolean; readonly entryCount: number; readonly sampleEntries: readonly string[] } {
  try {
    const info = statSync(dirPath)
    if (!info.isDirectory()) return { readable: false, entryCount: 0, sampleEntries: [] }
    const dirents = readdirSync(dirPath, { withFileTypes: true })
    const visible = dirents
      .filter(entry => !entry.name.startsWith('.') && !IGNORED_NAMES.has(entry.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const sampleEntries = visible.slice(0, maxEntries).map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    return { readable: true, entryCount: visible.length, sampleEntries }
  } catch (error: unknown) {
    // Missing or permission-denied reference directory degrades to an unreadable status row.
    void error
    return { readable: false, entryCount: 0, sampleEntries: [] }
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  const suffix = '\n…(truncated)\n</workspace_reference_packs>'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, budget)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end -= 1
  }
  return `${text.slice(0, end)}${suffix}`
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tempPath, filePath)
}

interface SystemPromptLike {
  context(options: {
    name: string
    order: number
    text: (context: { agent?: { session?: { header?: { cwd?: string } } } }) => string
  }): () => void
  getContextOrder(slot: string): number
}

/**
 * Durable Workspace read-only reference directory engine backed by an atomic JSON index.
 */
export class WorkspaceReferencePacksEngine implements WorkspaceReferencePacksService {
  private readonly storePath: string
  private readonly maxDirsPerWorkspace: number
  private readonly maxEntriesPerDir: number
  private readonly maxPromptBytes: number
  private readonly map = new Map<string, WorkspaceReferencePackEntry[]>()
  private writeChain: Promise<unknown> = Promise.resolve()

  /**
   * @param config - storage directory and scan/prompt bounds.
   */
  constructor(config: WorkspaceReferencePacksConfig) {
    if (typeof config.storageDir !== 'string' || config.storageDir.trim() === '') {
      throw new Error('workspace-reference-packs: storageDir must be a non-empty path')
    }
    this.storePath = join(config.storageDir, 'reference-packs.json')
    this.maxDirsPerWorkspace = Math.max(1, Math.floor(config.maxDirsPerWorkspace ?? DEFAULT_MAX_DIRS))
    this.maxEntriesPerDir = Math.max(1, Math.floor(config.maxEntriesPerDir ?? DEFAULT_MAX_ENTRIES_PER_DIR))
    this.maxPromptBytes = Math.max(256, Math.floor(config.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES))
    this.loadSync()
  }

  private loadSync(): void {
    if (!existsSync(this.storePath)) return
    try {
      const raw = readFileSync(this.storePath, 'utf8')
      const parsed = storedStoreSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) return
      for (const [key, list] of Object.entries(parsed.data)) {
        const cleaned: WorkspaceReferencePackEntry[] = list.map(entry => ({
          id: entry.id,
          path: entry.path,
          label: entry.label,
          ...(entry.description === undefined ? {} : { description: entry.description }),
        }))
        this.map.set(key, cleaned)
      }
    } catch (error: unknown) {
      // Corrupted JSON falls back to an empty registry instead of failing boot.
      void error
    }
  }

  /** {@inheritDoc WorkspaceReferencePacksService.listForWorkspace} */
  listForWorkspace(workspacePath: string): readonly WorkspaceReferencePackEntry[] {
    let key: string
    try {
      key = normalizeWorkspaceKeySync(workspacePath)
    } catch (error: unknown) {
      // Invalid or missing session cwd reports no reference packs.
      void error
      return []
    }
    const direct = this.map.get(key)
    if (direct !== undefined) return [...direct]
    return []
  }

  /** {@inheritDoc WorkspaceReferencePacksService.inspectForWorkspace} */
  async inspectForWorkspace(workspacePath: string): Promise<readonly WorkspaceReferencePackStatus[]> {
    const canonicalKey = await normalizeWorkspaceKeyAsync(workspacePath)
    const fallbackKey = normalizeWorkspaceKeySync(workspacePath)
    const entries = this.map.get(canonicalKey) ?? this.map.get(fallbackKey) ?? []
    return entries.map((entry) => {
      const facts = inspectDirectorySync(entry.path, this.maxEntriesPerDir)
      return {
        ...entry,
        readable: facts.readable,
        entryCount: facts.entryCount,
        sampleEntries: facts.sampleEntries,
      }
    })
  }

  /** {@inheritDoc WorkspaceReferencePacksService.setForWorkspace} */
  async setForWorkspace(
    workspacePath: string,
    entries: readonly WorkspaceReferencePackInput[],
  ): Promise<readonly WorkspaceReferencePackStatus[]> {
    const key = await normalizeWorkspaceKeyAsync(workspacePath)
    if (entries.length > this.maxDirsPerWorkspace) {
      throw new WorkspaceReferencePackError(
        `At most ${String(this.maxDirsPerWorkspace)} reference directories may be attached per workspace.`,
      )
    }
    const normalized: WorkspaceReferencePackEntry[] = []
    const seenPaths = new Set<string>()
    for (const raw of entries) {
      const item = validateAndNormalizeEntry(raw)
      let canonicalTarget = item.path
      try {
        const info = await stat(item.path)
        if (info.isDirectory()) canonicalTarget = await realpathNormalize(item.path)
      } catch (error: unknown) {
        // Keep the user-specified absolute path so temporarily unmounted folders remain manageable.
        void error
      }
      if (seenPaths.has(canonicalTarget)) continue
      seenPaths.add(canonicalTarget)
      normalized.push({ ...item, path: canonicalTarget })
    }

    const op = this.writeChain.then(async () => {
      if (normalized.length === 0) this.map.delete(key)
      else this.map.set(key, normalized)
      const record: Record<string, readonly WorkspaceReferencePackEntry[]> = {}
      for (const [k, v] of this.map.entries()) record[k] = v
      await atomicWriteJson(this.storePath, record)
    })
    this.writeChain = op.catch((error: unknown) => {
      // Keep the write queue usable if a transient filesystem error occurs.
      void error
    })
    await op
    return this.inspectForWorkspace(key)
  }

  /** {@inheritDoc WorkspaceReferencePacksService.renderPromptSection} */
  renderPromptSection(workspacePath: string): string {
    const entries = this.listForWorkspace(workspacePath)
    if (entries.length === 0) return ''
    const lines: string[] = [
      '<workspace_reference_packs>',
      'The following external directories are attached to this workspace as READ-ONLY reference libraries (templates, metric definitions, specs, and examples). Use read/search tools to consult them when relevant; NEVER attempt to modify or write inside them.',
    ]
    for (const entry of entries) {
      const facts = inspectDirectorySync(entry.path, this.maxEntriesPerDir)
      const desc = entry.description ? ` — ${entry.description}` : ''
      lines.push(`- ${entry.label} (${entry.path})${desc}`)
      if (!facts.readable) {
        lines.push('  [currently unavailable on disk]')
      } else if (facts.sampleEntries.length > 0) {
        const more = facts.entryCount > facts.sampleEntries.length
          ? `, … (+${String(facts.entryCount - facts.sampleEntries.length)} more)`
          : ''
        lines.push(`  Top-level files: ${facts.sampleEntries.join(', ')}${more}`)
      }
    }
    lines.push('</workspace_reference_packs>')
    return truncateUtf8(lines.join('\n'), this.maxPromptBytes)
  }
}

/** Cordis plugin name for Loader diagnostics. */
export const name = 'workspace-reference-packs'

/**
 * Cordis Host service mounting `ctx.workspaceReferencePacks` and contributing
 * the read-only `<workspace_reference_packs>` section into `systemPrompt`.
 */
export class WorkspaceReferencePacksPlugin extends Service {
  private readonly engine: WorkspaceReferencePacksEngine

  /**
   * @param ctx - Host root context.
   * @param config - validated storage and prompt-budget configuration.
   */
  constructor(ctx: Context, config: WorkspaceReferencePacksConfig) {
    super(ctx, 'workspaceReferencePacks')
    this.engine = new WorkspaceReferencePacksEngine(config)
  }

  protected [Service.init](): void {
    this.ctx.inject(['systemPrompt'], (scope: Context) => {
      const prompt = scope.get('systemPrompt') as SystemPromptLike | undefined
      if (prompt === undefined) return
      const order = typeof prompt.getContextOrder === 'function'
        ? prompt.getContextOrder('SANDBOX_POLICY') + 1
        : 55
      scope.effect(() => prompt.context({
        name: 'workspace:reference-packs',
        order,
        text: (context) => {
          const cwd = context.agent?.session?.header?.cwd
          if (typeof cwd !== 'string' || cwd.trim() === '') return ''
          return this.engine.renderPromptSection(cwd)
        },
      }), 'workspace-reference-packs: prompt context')
    })
  }

  /**
   * List configured read-only reference directories for one workspace.
   * @param workspacePath - absolute path of the owning workspace.
   * @returns configured reference pack entries.
   */
  listForWorkspace(workspacePath: string): readonly WorkspaceReferencePackEntry[] {
    return this.engine.listForWorkspace(workspacePath)
  }

  /**
   * Inspect configured reference directories and count readable top-level entries.
   * @param workspacePath - absolute path of the owning workspace.
   * @returns live readability and shallow-count statuses.
   */
  inspectForWorkspace(workspacePath: string): Promise<readonly WorkspaceReferencePackStatus[]> {
    return this.engine.inspectForWorkspace(workspacePath)
  }

  /**
   * Validate and atomically persist the full read-only reference pack list for one workspace.
   * @param workspacePath - absolute path of the owning workspace.
   * @param entries - validated reference pack inputs to persist.
   * @returns updated live statuses for the saved entries.
   */
  setForWorkspace(
    workspacePath: string,
    entries: readonly WorkspaceReferencePackInput[],
  ): Promise<readonly WorkspaceReferencePackStatus[]> {
    return this.engine.setForWorkspace(workspacePath, entries)
  }

  /**
   * Render the bounded `<workspace_reference_packs>` prompt section for one workspace.
   * @param workspacePath - absolute path of the owning workspace.
   * @returns rendered XML block, or empty string when none configured.
   */
  renderPromptSection(workspacePath: string): string {
    return this.engine.renderPromptSection(workspacePath)
  }
}

export default WorkspaceReferencePacksPlugin
