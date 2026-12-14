/**
 * Non-Git-compatible persistent artifact snapshot service (`artifactSnapshots`).
 *
 * Captures turn-level versions of knowledge-work and code artifacts (including
 * binary outputs like `.pptx`, `.docx`, `.xlsx`, `.pdf`, `.png` and text outputs
 * like `.md`, `.html`, `.csv`, `.py`, `.sql` produced by either file tools or
 * Python/Bash scripts), stores deduplicated SHA-256 blobs under a bounded LRU
 * disk quota, serves revision listings and text diffs, and performs safe atomic
 * restoration with automatic pre-restore backup snapshots.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { compareText } from './compare.ts'
import { canonicalPath, isInside, toPosix } from './paths.ts'
import type { WorkspaceDiffHunk } from './types.ts'

/** Stable Loader identity. */
export const name = 'artifact-snapshots'

/** Services observed for filesystem pre-write captures. */
export const inject = ['fs']

/** Default artifact extensions tracked across non-Git and Git workspaces. */
export const DEFAULT_TRACKED_EXTENSIONS: readonly string[] = [
  '.md', '.markdown', '.pptx', '.docx', '.xlsx', '.xls', '.csv', '.tsv',
  '.html', '.htm', '.pdf', '.py', '.sql', '.json', '.yaml', '.yml', '.png', '.svg',
]

/** Default directory names skipped during bounded workspace fingerprint scans. */
export const DEFAULT_IGNORED_DIRS: readonly string[] = [
  'node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build', '.dsh', '.reins',
]

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pptx', '.docx', '.xlsx', '.xls', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip',
])

/** Validated configuration bounds for {@link ArtifactSnapshotsService}. */
export interface ArtifactSnapshotsConfig {
  /** Root directory storing `blobs/` and per-session `sessions/<id>.json` indexes. */
  storageDir: string
  /** Maximum single file size in bytes eligible for snapshotting. */
  maxFileBytes: number
  /** Global blob store LRU disk quota in bytes. */
  maxTotalBytes: number
  /** Maximum files scanned per turn workspace walk. */
  maxScanFiles: number
  /** Maximum directory depth walked during workspace scans. */
  maxScanDepth: number
  /** Milliseconds allowed for one revision text diff before coarse fallback. */
  diffTimeoutMs: number
  /** Lowercase dot-prefixed extensions captured by workspace turn scans. */
  trackedExtensions: string[]
  /** Directory basenames ignored by workspace turn scans. */
  ignoredDirs: string[]
}

/** Schemastery validator for {@link ArtifactSnapshotsConfig}. */
export const Config: z<ArtifactSnapshotsConfig> = z.object({
  storageDir: z.string().default(join(homedir(), '.dsh', 'artifact-snapshots')),
  maxFileBytes: z.number().default(20 * 1024 * 1024),
  maxTotalBytes: z.number().default(500 * 1024 * 1024),
  maxScanFiles: z.number().default(10_000),
  maxScanDepth: z.number().default(8),
  diffTimeoutMs: z.number().default(150),
  trackedExtensions: z.array(z.string()).default([...DEFAULT_TRACKED_EXTENSIONS]),
  ignoredDirs: z.array(z.string()).default([...DEFAULT_IGNORED_DIRS]),
})

/** Origin of a recorded artifact revision. */
export type ArtifactRevisionSource =
  | 'pre-edit'
  | 'file-tool'
  | 'workspace-scan'
  | 'pre-restore-backup'
  | 'restore'

/** One immutable snapshot record belonging to a Session's workspace artifact. */
export interface ArtifactRevision {
  readonly id: string
  readonly sessionId: SessionId
  readonly turn: number
  readonly timestamp: number
  /** Posix workspace-relative path (or normalized display path). */
  readonly path: string
  readonly absolutePath: string
  readonly sha256: string
  readonly size: number
  readonly binary: boolean
  readonly source: ArtifactRevisionSource
}

/** Summary of one artifact path that has recorded revisions in a Session. */
export interface ArtifactFileSummary {
  readonly path: string
  readonly absolutePath: string
  readonly revisionCount: number
  readonly latest: ArtifactRevision
}

/** Unified text comparison between two revisions (or one revision and the current file on disk). */
export interface ArtifactRevisionDiff {
  readonly kind: 'text' | 'binary'
  readonly path: string
  readonly fromRevisionId: string
  readonly toRevisionId: string
  readonly added: number
  readonly deleted: number
  readonly coarse: boolean
  readonly hunks: readonly WorkspaceDiffHunk[]
}

/** Result returned after restoring a historical revision to disk. */
export interface ArtifactRestoreResult {
  readonly restoredRevision: ArtifactRevision
  readonly backupRevision?: ArtifactRevision
}

/** Persisted per-session revision index stored as JSON under `<storageDir>/sessions/`. */
interface SessionSnapshotIndex {
  readonly schemaVersion: 1
  readonly sessionId: SessionId
  readonly workspaceRoot: string
  readonly revisions: readonly ArtifactRevision[]
}

/** Host service exposing persistent artifact snapshots, diffs, and safe rollback. */
export interface ArtifactSnapshotsService {
  /** List all artifacts with recorded revisions for one Session. */
  listFiles(sessionId: SessionId): Promise<readonly ArtifactFileSummary[]>
  /** List recorded revisions for one artifact path (workspace-relative or absolute) in chronological order. */
  listRevisions(sessionId: SessionId, filePath: string): Promise<readonly ArtifactRevision[]>
  /** Read raw stored bytes of one revision from the content-addressable blob store. */
  readRevisionBytes(
    sessionId: SessionId,
    revisionId: string,
  ): Promise<{ readonly revision: ArtifactRevision; readonly bytes: Uint8Array } | undefined>
  /** Compare a historical revision against another revision or `'current'` (live file on disk). */
  diffRevisions(sessionId: SessionId, fromRevisionId: string, toRevisionId: string): Promise<ArtifactRevisionDiff | undefined>
  /** Safely restore a historical revision onto disk after recording a pre-restore backup revision. */
  restoreRevision(sessionId: SessionId, revisionId: string): Promise<ArtifactRestoreResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent content-addressable artifact snapshot service. */
    artifactSnapshots: ArtifactSnapshotsService
  }
  interface Events {
    /**
     * Emitted after a new artifact revision is persisted to the session snapshot index.
     * @mode emit
     * @param revision - Newly persisted artifact revision record.
     * @param workspaceRoot - Absolute workspace root recorded for the session.
     */
    'artifact-snapshots/recorded'(revision: ArtifactRevision, workspaceRoot: string): void
  }
}

interface FileFingerprint {
  readonly absolutePath: string
  readonly mtimeMs: number
  readonly size: number
}

interface ActiveTurnContext {
  readonly turn: number
  readonly workspaceRoot: string
  readonly baseline: Map<string, FileFingerprint>
  readonly touchedAbsolute: Set<string>
  readonly preCaptured: Set<string>
  finalized: boolean
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isBinaryContent(filePath: string, bytes: Uint8Array): boolean {
  const ext = extname(filePath).toLowerCase()
  if (BINARY_EXTENSIONS.has(ext)) return true
  const probeLimit = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < probeLimit; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

async function atomicWriteFile(filePath: string, content: Uint8Array | string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, content)
    await rename(tempPath, filePath)
  } finally {
    await rm(tempPath, { force: true }).catch((error: unknown) => {
      // Best-effort cleanup of temp file if rename succeeded or failed midway.
      void error
    })
  }
}

function safeSessionFileName(sessionId: SessionId): string {
  return `${encodeURIComponent(sessionId)}.json`
}

function eligibleRoot(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Core storage, workspace scanning, deduplication, quota eviction, and restoration engine
 * shared by the Cordis plugin and direct unit tests.
 */
export class ArtifactSnapshotEngine implements ArtifactSnapshotsService {
  private readonly blobsDir: string
  private readonly sessionsDir: string
  private readonly trackedExtensions: ReadonlySet<string>
  private readonly ignoredDirs: ReadonlySet<string>
  private readonly sessionChains = new Map<SessionId, Promise<void>>()
  private readonly activeTurns = new Map<SessionId, ActiveTurnContext>()
  private readonly sessionRoots = new Map<SessionId, string>()
  private readonly indexCache = new Map<SessionId, SessionSnapshotIndex>()

  /**
   * @param config - validated bounds and storage root.
   * @param warn - diagnostic reporter for recoverable scan or I/O issues.
   * @param onRecorded - optional observer notified whenever a new revision is persisted.
   */
  constructor(
    private readonly config: ArtifactSnapshotsConfig,
    private readonly warn: (message: string) => void = () => {},
    private readonly onRecorded?: (revision: ArtifactRevision, workspaceRoot: string) => void,
  ) {
    this.blobsDir = join(config.storageDir, 'blobs')
    this.sessionsDir = join(config.storageDir, 'sessions')
    this.trackedExtensions = new Set(config.trackedExtensions.map(ext => ext.toLowerCase()))
    this.ignoredDirs = new Set(config.ignoredDirs)
  }

  /**
   * Record or update the active workspace root for a Session.
   * @param sessionId - owning Session identifier.
   * @param workspaceRoot - absolute working directory path for the Session.
   */
  setWorkspaceRoot(sessionId: SessionId, workspaceRoot: string): void {
    this.sessionRoots.set(sessionId, workspaceRoot)
  }

  /**
   * Capture a turn-start workspace fingerprint baseline for tracked extensions.
   * @param sessionId - owning Session.
   * @param turn - turn number from `turn/start`.
   * @param workspaceRoot - Session's current working directory.
   */
  onTurnStart(sessionId: SessionId, turn: number, workspaceRoot: string): Promise<void> {
    this.sessionRoots.set(sessionId, workspaceRoot)
    return this.enqueue(sessionId, async () => {
      const canonicalRoot = await canonicalPath(workspaceRoot)
      const baseline = await this.scanWorkspace(canonicalRoot)
      this.activeTurns.set(sessionId, {
        turn,
        workspaceRoot: canonicalRoot,
        baseline,
        touchedAbsolute: new Set(),
        preCaptured: new Set(),
        finalized: false,
      })
    })
  }

  /**
   * Capture a file's pre-edit bytes before a file tool mutates it so even Turn 1 edits remain recoverable.
   * @param sessionId - owning Session.
   * @param absolutePath - resolved process path about to be mutated.
   */
  onPreFileMutation(sessionId: SessionId, absolutePath: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const active = this.activeTurns.get(sessionId)
      if (active === undefined) return
      const canonical = await canonicalPath(absolutePath)
      active.touchedAbsolute.add(canonical)
      if (active.preCaptured.has(canonical)) return
      active.preCaptured.add(canonical)
      if (!isInside(active.workspaceRoot, canonical)) return
      const relPath = toPosix(relative(active.workspaceRoot, canonical))
      if (relPath === '' || relPath.startsWith('..')) return
      await this.captureFileRevision(sessionId, active.workspaceRoot, relPath, canonical, active.turn, 'pre-edit')
    })
  }

  /**
   * Compare turn-end workspace fingerprints against turn-start baseline plus file-tool touches,
   * snapshotting every newly created or modified tracked artifact (including Python/Bash outputs).
   * @param sessionId - owning Session.
   * @param turn - turn number ending or stopping.
   */
  onTurnEnd(sessionId: SessionId, turn: number): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const active = this.activeTurns.get(sessionId)
      if (active === undefined || active.turn !== turn || active.finalized) return
      active.finalized = true

      const afterScan = await this.scanWorkspace(active.workspaceRoot)
      const protectedBlobs = new Set<string>()
      const capturedPaths = new Set<string>()

      for (const [relPath, afterFp] of afterScan) {
        const beforeFp = active.baseline.get(relPath)
        const modified = beforeFp === undefined
          || beforeFp.size !== afterFp.size
          || beforeFp.mtimeMs !== afterFp.mtimeMs
        if (!modified) continue
        const source: ArtifactRevisionSource = active.touchedAbsolute.has(afterFp.absolutePath)
          ? 'file-tool'
          : 'workspace-scan'
        const rev = await this.captureFileRevision(
          sessionId, active.workspaceRoot, relPath, afterFp.absolutePath, turn, source,
        )
        if (rev !== undefined) {
          protectedBlobs.add(rev.sha256)
          capturedPaths.add(afterFp.absolutePath)
        }
      }

      // Also capture files edited by file tools whose extensions fall outside `trackedExtensions`.
      for (const touchedAbs of active.touchedAbsolute) {
        if (capturedPaths.has(touchedAbs) || !isInside(active.workspaceRoot, touchedAbs)) continue
        const relPath = toPosix(relative(active.workspaceRoot, touchedAbs))
        if (relPath === '' || relPath.startsWith('..')) continue
        const rev = await this.captureFileRevision(
          sessionId, active.workspaceRoot, relPath, touchedAbs, turn, 'file-tool',
        )
        if (rev !== undefined) protectedBlobs.add(rev.sha256)
      }

      if (protectedBlobs.size > 0) {
        await this.enforceQuota(protectedBlobs)
      }
    })
  }

  /**
   * Wait until all queued snapshot operations for a Session finish.
   * @param sessionId - owning Session identifier.
   */
  async settled(sessionId: SessionId): Promise<void> {
    await (this.sessionChains.get(sessionId) ?? Promise.resolve())
  }

  /** {@inheritDoc ArtifactSnapshotsService.listFiles} */
  async listFiles(sessionId: SessionId): Promise<readonly ArtifactFileSummary[]> {
    await this.settled(sessionId)
    const index = await this.loadIndex(sessionId)
    if (index === undefined) return []
    const byPath = new Map<string, ArtifactRevision[]>()
    for (const rev of index.revisions) {
      const list = byPath.get(rev.path)
      if (list !== undefined) list.push(rev)
      else byPath.set(rev.path, [rev])
    }
    const summaries: ArtifactFileSummary[] = []
    for (const [path, list] of byPath) {
      const latest = list.at(-1)
      if (latest === undefined) continue
      summaries.push({
        path,
        absolutePath: latest.absolutePath,
        revisionCount: list.length,
        latest,
      })
    }
    summaries.sort((a, b) => b.latest.timestamp - a.latest.timestamp)
    return summaries
  }

  /** {@inheritDoc ArtifactSnapshotsService.listRevisions} */
  async listRevisions(sessionId: SessionId, filePath: string): Promise<readonly ArtifactRevision[]> {
    await this.settled(sessionId)
    const index = await this.loadIndex(sessionId)
    if (index === undefined) return []
    const normalized = await this.normalizeLookupPath(index.workspaceRoot, filePath)
    return index.revisions.filter(rev =>
      rev.path === normalized.relPath
      || rev.absolutePath === normalized.absolutePath
      || toPosix(rev.path) === toPosix(filePath),
    )
  }

  /** {@inheritDoc ArtifactSnapshotsService.readRevisionBytes} */
  async readRevisionBytes(
    sessionId: SessionId,
    revisionId: string,
  ): Promise<{ readonly revision: ArtifactRevision; readonly bytes: Uint8Array } | undefined> {
    await this.settled(sessionId)
    const index = await this.loadIndex(sessionId)
    const revision = index?.revisions.find(rev => rev.id === revisionId)
    if (revision === undefined) return undefined
    const blobPath = join(this.blobsDir, revision.sha256)
    try {
      const bytes = await readFile(blobPath)
      return { revision, bytes }
    } catch (error: unknown) {
      // Evicted or missing blob degrades cleanly to undefined so callers surface unavailable state.
      void error
      return undefined
    }
  }

  /** {@inheritDoc ArtifactSnapshotsService.diffRevisions} */
  async diffRevisions(
    sessionId: SessionId,
    fromRevisionId: string,
    toRevisionId: string,
  ): Promise<ArtifactRevisionDiff | undefined> {
    await this.settled(sessionId)
    const fromData = await this.readRevisionBytes(sessionId, fromRevisionId)
    if (fromData === undefined) return undefined
    let toBytes: Uint8Array | null
    let toBinary = fromData.revision.binary

    if (toRevisionId === 'current') {
      try {
        const live = await readFile(fromData.revision.absolutePath)
        toBytes = live
        toBinary = isBinaryContent(fromData.revision.path, live)
      } catch (error: unknown) {
        // Missing current file compares against empty deletion side.
        void error
        toBytes = null
      }
    } else {
      const toData = await this.readRevisionBytes(sessionId, toRevisionId)
      if (toData === undefined) return undefined
      toBytes = toData.bytes
      toBinary = toData.revision.binary
    }

    if (fromData.revision.binary || toBinary) {
      return {
        kind: 'binary',
        path: fromData.revision.path,
        fromRevisionId,
        toRevisionId,
        added: 0,
        deleted: 0,
        coarse: false,
        hunks: [],
      }
    }

    const beforeText = new TextDecoder('utf-8', { fatal: false }).decode(fromData.bytes)
    const afterText = toBytes === null ? null : new TextDecoder('utf-8', { fatal: false }).decode(toBytes)
    const comparison = compareText(beforeText, afterText, this.config.diffTimeoutMs)
    return {
      kind: 'text',
      path: fromData.revision.path,
      fromRevisionId,
      toRevisionId,
      added: comparison.added,
      deleted: comparison.deleted,
      coarse: comparison.coarse,
      hunks: comparison.hunks,
    }
  }

  /** {@inheritDoc ArtifactSnapshotsService.restoreRevision} */
  async restoreRevision(sessionId: SessionId, revisionId: string): Promise<ArtifactRestoreResult> {
    let outcome: ArtifactRestoreResult | undefined
    await this.enqueue(sessionId, async () => {
      const index = await this.loadIndex(sessionId)
      if (index === undefined) {
        throw new Error(`artifact-snapshots: no snapshot history for session "${sessionId}"`)
      }
      const target = index.revisions.find(rev => rev.id === revisionId)
      if (target === undefined) {
        throw new Error(`artifact-snapshots: revision "${revisionId}" not found`)
      }
      const canonicalRoot = await canonicalPath(index.workspaceRoot)
      const resolvedTarget = await canonicalPath(target.absolutePath)
      if (!isInside(canonicalRoot, resolvedTarget)) {
        throw new Error(`artifact-snapshots: refusing to restore outside workspace root (${target.path})`)
      }

      const blobPath = join(this.blobsDir, target.sha256)
      const targetBytes = await readFile(blobPath)

      // Always protect current on-disk state with a pre-restore backup revision before overwriting.
      const backupRevision = await this.captureFileRevision(
        sessionId, canonicalRoot, target.path, resolvedTarget, target.turn, 'pre-restore-backup',
      )

      await atomicWriteFile(resolvedTarget, targetBytes)
      const restoredRevision = await this.appendRevision(sessionId, canonicalRoot, {
        turn: target.turn,
        path: target.path,
        absolutePath: resolvedTarget,
        sha256: target.sha256,
        size: targetBytes.byteLength,
        binary: target.binary,
        source: 'restore',
      }, true)

      outcome = {
        restoredRevision,
        ...(backupRevision === undefined ? {} : { backupRevision }),
      }
    })
    if (outcome === undefined) {
      throw new Error(`artifact-snapshots: restore failed for revision "${revisionId}"`)
    }
    return outcome
  }

  private enqueue(sessionId: SessionId, task: () => Promise<void>): Promise<void> {
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve()
    const next = previous.then(task, task).catch((error: unknown) => {
      this.warn(`artifact-snapshots(${sessionId}): ${error instanceof Error ? error.message : String(error)}`)
      throw error
    })
    const safeChain = next.catch((error: unknown) => {
      // Keep the per-session promise chain alive for later turns after reporting the error.
      void error
    })
    this.sessionChains.set(sessionId, safeChain)
    return next
  }

  private async normalizeLookupPath(
    workspaceRoot: string,
    filePath: string,
  ): Promise<{ readonly relPath: string; readonly absolutePath: string }> {
    const canonicalRoot = await canonicalPath(workspaceRoot)
    const candidateAbs = isAbsolute(filePath) ? resolve(filePath) : resolve(canonicalRoot, filePath)
    const canonicalTarget = await canonicalPath(candidateAbs)
    const relPath = isInside(canonicalRoot, canonicalTarget)
      ? toPosix(relative(canonicalRoot, canonicalTarget))
      : toPosix(filePath)
    return { relPath, absolutePath: canonicalTarget }
  }

  private async scanWorkspace(canonicalRoot: string): Promise<Map<string, FileFingerprint>> {
    const results = new Map<string, FileFingerprint>()
    if (!existsSync(canonicalRoot)) return results
    let visited = 0

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > this.config.maxScanDepth || visited >= this.config.maxScanFiles) return
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error: unknown) {
        // Unreadable subdirectories are skipped without aborting workspace snapshotting.
        void error
        return
      }
      for (const entry of entries) {
        if (visited >= this.config.maxScanFiles) return
        if (entry.isSymbolicLink()) continue
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (this.ignoredDirs.has(entry.name)) continue
          await walk(fullPath, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        visited += 1
        const ext = extname(entry.name).toLowerCase()
        if (!this.trackedExtensions.has(ext)) continue
        try {
          const info = await stat(fullPath)
          if (info.size > this.config.maxFileBytes) continue
          const relPath = toPosix(relative(canonicalRoot, fullPath))
          results.set(relPath, {
            absolutePath: fullPath,
            mtimeMs: info.mtimeMs,
            size: info.size,
          })
        } catch (error: unknown) {
          // Disappearing temp files during scan are skipped cleanly.
          void error
        }
      }
    }

    await walk(canonicalRoot, 0)
    return results
  }

  private async captureFileRevision(
    sessionId: SessionId,
    workspaceRoot: string,
    relPath: string,
    absolutePath: string,
    turn: number,
    source: ArtifactRevisionSource,
  ): Promise<ArtifactRevision | undefined> {
    let info
    try {
      info = await stat(absolutePath)
    } catch (error: unknown) {
      // File may not exist before creation (e.g. pre-edit on new file).
      void error
      return undefined
    }
    if (!info.isFile() || info.size > this.config.maxFileBytes) return undefined
    let bytes: Uint8Array
    try {
      bytes = await readFile(absolutePath)
    } catch (error: unknown) {
      // Unreadable file is skipped rather than aborting turn settlement.
      void error
      return undefined
    }
    if (bytes.byteLength > this.config.maxFileBytes) return undefined

    const digest = sha256Of(bytes)
    await this.storeBlob(digest, bytes)
    const binary = isBinaryContent(relPath, bytes)
    return this.appendRevision(sessionId, workspaceRoot, {
      turn,
      path: relPath,
      absolutePath,
      sha256: digest,
      size: bytes.byteLength,
      binary,
      source,
    }, source === 'pre-restore-backup')
  }

  private async storeBlob(digest: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true })
    const blobPath = join(this.blobsDir, digest)
    if (existsSync(blobPath)) {
      const now = new Date()
      await utimes(blobPath, now, now).catch((error: unknown) => {
        // Touching LRU mtime is best-effort on read-only or restricted filesystems.
        void error
      })
      return
    }
    await atomicWriteFile(blobPath, bytes)
  }

  private async loadIndex(sessionId: SessionId): Promise<SessionSnapshotIndex | undefined> {
    const cached = this.indexCache.get(sessionId)
    if (cached !== undefined) return cached
    const file = join(this.sessionsDir, safeSessionFileName(sessionId))
    try {
      const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (typeof raw !== 'object' || raw === null) return undefined
      const record = raw as Partial<SessionSnapshotIndex>
      if (record.schemaVersion !== 1 || !Array.isArray(record.revisions) || typeof record.workspaceRoot !== 'string') {
        return undefined
      }
      const parsed: SessionSnapshotIndex = {
        schemaVersion: 1,
        sessionId,
        workspaceRoot: record.workspaceRoot,
        revisions: record.revisions,
      }
      this.indexCache.set(sessionId, parsed)
      return parsed
    } catch (error: unknown) {
      // Absent or corrupted index starts fresh cleanly.
      void error
      return undefined
    }
  }

  private async appendRevision(
    sessionId: SessionId,
    workspaceRoot: string,
    entry: Omit<ArtifactRevision, 'id' | 'sessionId' | 'timestamp'>,
    allowDuplicateHash: boolean,
  ): Promise<ArtifactRevision> {
    const existing = await this.loadIndex(sessionId)
    const revisions = existing?.revisions ?? []
    if (!allowDuplicateHash) {
      const lastForPath = revisions.findLast(rev => rev.path === entry.path)
      if (lastForPath !== undefined && lastForPath.sha256 === entry.sha256) {
        return lastForPath
      }
    }
    const created: ArtifactRevision = {
      id: `rev-${String(Date.now())}-${randomUUID().slice(0, 8)}`,
      sessionId,
      timestamp: Date.now(),
      ...entry,
    }
    const nextIndex: SessionSnapshotIndex = {
      schemaVersion: 1,
      sessionId,
      workspaceRoot: existing?.workspaceRoot ?? workspaceRoot,
      revisions: [...revisions, created],
    }
    this.indexCache.set(sessionId, nextIndex)
    await atomicWriteFile(
      join(this.sessionsDir, safeSessionFileName(sessionId)),
      `${JSON.stringify(nextIndex, null, 2)}\n`,
    )
    this.onRecorded?.(created, nextIndex.workspaceRoot)
    return created
  }

  /**
   * Enforce global `maxTotalBytes` disk quota by evicting oldest blobs first.
   * @param protectedDigests - SHA-256 digests kept from eviction during the current write.
   * @returns number of evicted blob files.
   */
  async enforceQuota(protectedDigests: ReadonlySet<string> = new Set()): Promise<number> {
    if (!existsSync(this.blobsDir)) return 0
    const entries = await readdir(this.blobsDir, { withFileTypes: true })
    const blobs: Array<{ readonly digest: string; readonly fullPath: string; readonly size: number; readonly mtimeMs: number }> = []
    let totalBytes = 0
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.endsWith('.tmp')) continue
      const fullPath = join(this.blobsDir, entry.name)
      try {
        const info = await stat(fullPath)
        totalBytes += info.size
        blobs.push({ digest: entry.name, fullPath, size: info.size, mtimeMs: info.mtimeMs })
      } catch (error: unknown) {
        // Concurrent unlink is ignored.
        void error
      }
    }
    if (totalBytes <= this.config.maxTotalBytes) return 0
    blobs.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let evicted = 0
    for (const blob of blobs) {
      if (totalBytes <= this.config.maxTotalBytes) break
      if (protectedDigests.has(blob.digest)) continue
      try {
        await rm(blob.fullPath, { force: true })
        totalBytes -= blob.size
        evicted += 1
      } catch (error: unknown) {
        // Best-effort eviction never interrupts turn completion.
        void error
      }
    }
    return evicted
  }
}

/**
 * Cordis plugin mounting persistent non-Git artifact snapshots (`ctx.artifactSnapshots`).
 * @param ctx - Host context carrying `fs` and session lifecycle events.
 * @param config - validated storage, size, scan, and quota bounds.
 */
export function apply(ctx: Context, config: ArtifactSnapshotsConfig): void {
  for (const [field, value] of [
    ['maxFileBytes', config.maxFileBytes],
    ['maxTotalBytes', config.maxTotalBytes],
    ['maxScanFiles', config.maxScanFiles],
    ['maxScanDepth', config.maxScanDepth],
    ['diffTimeoutMs', config.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`artifact-snapshots requires a positive integer ${field}`)
    }
  }

  const engine = new ArtifactSnapshotEngine(
    config,
    (message) => { ctx.logger.warn(message) },
    (revision, workspaceRoot) => { ctx.emit('artifact-snapshots/recorded', revision, workspaceRoot) },
  )
  const mutations = new WeakMap<object, SessionId>()
  ctx.provide('artifactSnapshots', engine)

  ctx.on('session/event', (session, event) => {
    const root = eligibleRoot(session)
    if (root === undefined) return
    if (event.type === 'turn/start') {
      const currentDir = ctx.get('workingDirectory')?.get(session) ?? root
      void engine.onTurnStart(session.id, event.data.turn, currentDir)
    } else if (event.type === 'workspace-root/change') {
      engine.setWorkspaceRoot(session.id, event.data.cwd)
    } else if (event.type === 'turn/end') {
      void engine.onTurnEnd(session.id, event.data.turn)
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (eligibleRoot(agent.session) === undefined) return
    await engine.onTurnEnd(agent.session.id, turn)
  })

  const capturePreMutation = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const sessionId = actor === undefined ? undefined : mutations.get(actor)
    if (sessionId === undefined) return
    await engine.onPreFileMutation(sessionId, ctx.fs.processPath(target))
  }

  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await capturePreMutation(target, actor)
    return intent
  }, { prepend: true })

  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await capturePreMutation(target, actor)
    return intent
  }, { prepend: true })

  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next()
    await capturePreMutation(target, actor)
    return intent
  }, { prepend: true })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    if (session !== undefined && eligibleRoot(session) !== undefined) {
      mutations.set(exec, session.id)
      await engine.settled(session.id)
    }
    return next()
  })
}
