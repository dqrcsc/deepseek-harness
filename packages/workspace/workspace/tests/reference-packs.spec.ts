import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  WorkspaceReferencePackError,
  WorkspaceReferencePacksEngine,
} from '../src/reference-packs.ts'

const dirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('WorkspaceReferencePacksEngine (WP4 Context Pack)', () => {
  it('persists validated read-only reference dirs, inspects shallow entries, and caps prompt bytes', async () => {
    const storageDir = await makeTempDir('reins-refpacks-store-')
    const workspaceDir = await makeTempDir('reins-refpacks-ws-')
    const templatesDir = await makeTempDir('reins-refpacks-tpl-')

    await writeFile(join(templatesDir, 'brand-master.pptx'), 'dummy', 'utf8')
    await writeFile(join(templatesDir, 'metrics-glossary.md'), '# Metrics', 'utf8')
    await writeFile(join(templatesDir, '.hidden'), 'skip', 'utf8')
    await mkdir(join(templatesDir, 'charts'))

    const engine = new WorkspaceReferencePacksEngine({
      storageDir,
      maxDirsPerWorkspace: 5,
      maxEntriesPerDir: 2,
      maxPromptBytes: 600,
    })

    const saved = await engine.setForWorkspace(workspaceDir, [
      {
        path: templatesDir,
        label: '品牌模板库',
        description: '官方汇报母版与指标口径',
      },
      // Duplicate path should deduplicate cleanly.
      {
        path: templatesDir,
        label: '重复路径',
      },
    ])

    expect(saved).toHaveLength(1)
    expect(saved[0]?.readable).toBe(true)
    expect(saved[0]?.entryCount).toBe(3)
    expect(saved[0]?.sampleEntries).toEqual(['charts/', 'brand-master.pptx'])

    // Reload from disk verifies persistence.
    const reloaded = new WorkspaceReferencePacksEngine({
      storageDir,
      maxEntriesPerDir: 2,
      maxPromptBytes: 400,
    })
    const prompt = reloaded.renderPromptSection(workspaceDir)
    expect(prompt).toContain('<workspace_reference_packs>')
    expect(prompt).toContain('READ-ONLY')
    expect(prompt).toContain('品牌模板库')
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(400)
  })

  it('rejects relative paths and degrades gracefully when a configured directory disappears', async () => {
    const storageDir = await makeTempDir('reins-refpacks-err-')
    const workspaceDir = await makeTempDir('reins-refpacks-ws2-')
    const missingDir = join(workspaceDir, 'does-not-exist-yet')

    const engine = new WorkspaceReferencePacksEngine({ storageDir })
    await expect(engine.setForWorkspace(workspaceDir, [{ path: 'relative/path' }]))
      .rejects.toThrow(WorkspaceReferencePackError)

    const saved = await engine.setForWorkspace(workspaceDir, [{ path: missingDir, label: '缺失目录' }])
    expect(saved[0]?.readable).toBe(false)
    expect(engine.renderPromptSection(workspaceDir)).toContain('currently unavailable on disk')
  })
})
