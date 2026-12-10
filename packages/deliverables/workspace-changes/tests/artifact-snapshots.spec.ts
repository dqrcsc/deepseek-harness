import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ArtifactSnapshotEngine,
  DEFAULT_IGNORED_DIRS,
  DEFAULT_TRACKED_EXTENSIONS,
  type ArtifactSnapshotsConfig,
} from '../src/artifact-snapshots.ts'

const cleanupDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function makeConfig(storageDir: string, overrides: Partial<ArtifactSnapshotsConfig> = {}): ArtifactSnapshotsConfig {
  return {
    storageDir,
    maxFileBytes: 20 * 1024 * 1024,
    maxTotalBytes: 500 * 1024 * 1024,
    maxScanFiles: 10_000,
    maxScanDepth: 8,
    diffTimeoutMs: 150,
    trackedExtensions: [...DEFAULT_TRACKED_EXTENSIONS],
    ignoredDirs: [...DEFAULT_IGNORED_DIRS],
    ...overrides,
  }
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('WP2 ArtifactSnapshotEngine (non-Git persistent snapshots)', () => {
  it('captures binary (.pptx) and text (.html, .csv) outputs produced by external scripts across turns, deduplicates blobs, computes diffs, and safely restores with pre-restore backup', async () => {
    const workspaceDir = makeTempDir('reins-wp2-workspace-')
    const storageDir = makeTempDir('reins-wp2-storage-')
    const sid = SessionId('sess-non-git-1')
    const engine = new ArtifactSnapshotEngine(makeConfig(storageDir))

    // Seed an existing HTML report before Turn 1.
    const reportPath = join(workspaceDir, 'report.html')
    writeFileSync(reportPath, '<h1>Q3 Summary</h1>\n<p>Revenue: 100</p>\n', 'utf8')

    // Turn 1: simulate a Python script creating a binary deck.pptx and updating report.html + data.csv.
    await engine.onTurnStart(sid, 1, workspaceDir)
    const pptxPath = join(workspaceDir, 'deck.pptx')
    const pptxV1 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03])
    writeFileSync(pptxPath, pptxV1)
    writeFileSync(reportPath, '<h1>Q4 Summary</h1>\n<p>Revenue: 140</p>\n', 'utf8')
    const futureT1 = new Date(Date.now() + 2000)
    utimesSync(reportPath, futureT1, futureT1)
    writeFileSync(join(workspaceDir, 'metrics.csv'), 'region,sales\neast,100\n', 'utf8')
    await engine.onTurnEnd(sid, 1)

    // Turn 2: script revises deck.pptx and report.html again.
    await engine.onTurnStart(sid, 2, workspaceDir)
    const pptxV2 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x09, 0x08, 0x07, 0x06])
    writeFileSync(pptxPath, pptxV2)
    const futureT2 = new Date(Date.now() + 4000)
    utimesSync(pptxPath, futureT2, futureT2)
    writeFileSync(reportPath, '<h1>Q4 Final Summary</h1>\n<p>Revenue: 160</p>\n', 'utf8')
    utimesSync(reportPath, futureT2, futureT2)
    await engine.onTurnEnd(sid, 2)

    const files = await engine.listFiles(sid)
    expect(files.map(item => item.path).sort()).toEqual(['deck.pptx', 'metrics.csv', 'report.html'])

    const pptxRevs = await engine.listRevisions(sid, 'deck.pptx')
    expect(pptxRevs).toHaveLength(2)
    expect(pptxRevs[0]?.binary).toBe(true)
    expect(pptxRevs[0]?.source).toBe('workspace-scan')
    expect(pptxRevs[1]?.size).toBe(pptxV2.byteLength)

    const reportRevs = await engine.listRevisions(sid, reportPath)
    expect(reportRevs).toHaveLength(2)

    const reportFirst = reportRevs[0]
    const pptxFirst = pptxRevs[0]
    const pptxSecond = pptxRevs[1]
    expect(reportFirst).toBeDefined()
    expect(pptxFirst).toBeDefined()
    expect(pptxSecond).toBeDefined()
    if (reportFirst === undefined || pptxFirst === undefined || pptxSecond === undefined) return

    // Diff between Turn 1 HTML revision and live on-disk Turn 2 HTML.
    const diff = await engine.diffRevisions(sid, reportFirst.id, 'current')
    expect(diff?.kind).toBe('text')
    expect(diff?.added).toBeGreaterThan(0)
    expect(diff?.deleted).toBeGreaterThan(0)

    // Restore Turn 1 deck.pptx: must first create a pre-restore-backup of v2, then write v1 bytes.
    const restored = await engine.restoreRevision(sid, pptxFirst.id)
    expect(restored.backupRevision?.source).toBe('pre-restore-backup')
    expect(restored.restoredRevision.source).toBe('restore')
    expect(Buffer.compare(readFileSync(pptxPath), pptxV1)).toBe(0)

    // Blob store deduplicates identical payloads (v1 + v2 = 2 blobs for deck.pptx even after restore).
    const afterRestoreRevs = await engine.listRevisions(sid, 'deck.pptx')
    expect(afterRestoreRevs.at(-1)?.sha256).toBe(pptxFirst.sha256)
    expect(afterRestoreRevs.some(r => r.source === 'pre-restore-backup' && r.sha256 === pptxSecond.sha256)).toBe(true)

    // Re-instantiating engine reads persisted session index cleanly across restarts.
    const reloadedEngine = new ArtifactSnapshotEngine(makeConfig(storageDir))
    const reloadedFiles = await reloadedEngine.listFiles(sid)
    expect(reloadedFiles).toHaveLength(3)
  })

  it('enforces maxTotalBytes global blob quota via LRU eviction while protecting current-turn blobs', async () => {
    const workspaceDir = makeTempDir('reins-wp2-quota-ws-')
    const storageDir = makeTempDir('reins-wp2-quota-st-')
    const sid = SessionId('sess-quota-1')
    const engine = new ArtifactSnapshotEngine(makeConfig(storageDir, { maxTotalBytes: 250 }))

    const fileA = join(workspaceDir, 'a.md')
    const fileB = join(workspaceDir, 'b.md')
    const fileC = join(workspaceDir, 'c.md')

    await engine.onTurnStart(sid, 1, workspaceDir)
    writeFileSync(fileA, 'A'.repeat(150), 'utf8')
    await engine.onTurnEnd(sid, 1)

    await new Promise(resolveSleep => setTimeout(resolveSleep, 25))
    await engine.onTurnStart(sid, 2, workspaceDir)
    writeFileSync(fileB, 'B'.repeat(150), 'utf8')
    await engine.onTurnEnd(sid, 2)

    await new Promise(resolveSleep => setTimeout(resolveSleep, 25))
    await engine.onTurnStart(sid, 3, workspaceDir)
    writeFileSync(fileC, 'C'.repeat(150), 'utf8')
    await engine.onTurnEnd(sid, 3)

    const blobs = readdirSync(join(storageDir, 'blobs'))
    // 3 * 150 = 450 bytes > 250 quota -> at least 2 oldest blobs evicted, newest blob C protected!
    expect(blobs.length).toBeLessThanOrEqual(1)
    const revC = (await engine.listRevisions(sid, 'c.md'))[0]
    expect(revC).toBeDefined()
    if (revC === undefined) return
    const bytesC = await engine.readRevisionBytes(sid, revC.id)
    expect(bytesC?.bytes.byteLength).toBe(150)
  })
})
