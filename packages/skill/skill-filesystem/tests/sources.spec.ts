import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import SkillSourcesConfig, { expandSkillDirectoryPath } from '../src/sources.ts'

const roots: Context[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SkillSourcesConfig', () => {
  it('expands home shorthand paths and ignores empty entries', () => {
    expect(expandSkillDirectoryPath('   ', '/fake/home')).toBeUndefined()
    expect(expandSkillDirectoryPath('~', '/fake/home')).toBe(resolve('/fake/home'))
    expect(expandSkillDirectoryPath('~/custom/skills', '/fake/home')).toBe(resolve('/fake/home/custom/skills'))
  })

  it('discovers existing Codex and Claude directories alongside deduplicated extra dirs', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'reins-skill-sources-'))
    tempDirs.push(fakeHome)
    const codexDir = join(fakeHome, '.codex', 'skills')
    mkdirSync(codexDir, { recursive: true })
    // Intentionally omit ~/.claude/skills so only existing tool directories are returned.

    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SkillSourcesConfig, {
      includeCodexSkills: true,
      includeClaudeSkills: true,
      extraSkillDirs: ['~/team-skills', codexDir, '  '],
    })

    expect(ctx.skillSources?.extraDirs(fakeHome)).toEqual([
      resolve(codexDir),
      resolve(join(fakeHome, 'team-skills')),
    ])
  })
})
