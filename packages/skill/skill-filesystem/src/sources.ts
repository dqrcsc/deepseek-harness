/**
 * Host-owned user preferences for cross-tool skill directories (Codex, Claude Code,
 * and custom local skill roots) consumed live by `FileSystemSkillProvider`.
 *
 * @module @deepseek-ai/dsh-skill-filesystem/sources
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Live user preference naming extra local skill root directories. */
    skillSources?: SkillSourcesConfig
  }
}

/** Live volatile configuration for cross-tool skill directory discovery. */
export interface SkillSourcesPluginConfig {
  /** Automatically scan `~/.codex/skills` when present on disk. */
  includeCodexSkills: Volatile<boolean>
  /** Automatically scan `~/.claude/skills` when present on disk. */
  includeClaudeSkills: Volatile<boolean>
  /** Additional user-configured local skill directories (`~` prefix supported). */
  extraSkillDirs: Volatile<string[]>
}

/**
 * Expand a leading `~` or `~/` home shorthand and normalize to an absolute path.
 * @param rawPath - raw user-entered directory path.
 * @param home - home directory override (defaults to `os.homedir()`).
 * @returns resolved absolute path, or `undefined` for blank strings.
 */
export function expandSkillDirectoryPath(rawPath: string, home: string = homedir()): string | undefined {
  const trimmed = rawPath.trim()
  if (trimmed === '') return undefined
  if (trimmed === '~') return resolve(home)
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(join(home, trimmed.slice(2)))
  }
  return resolve(trimmed)
}

function isReadableDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch (error) {
    // Permission errors or broken symlinks treat the candidate directory as absent.
    void error
    return false
  }
}

/**
 * Manages live cross-tool skill directory preferences and notifies `FileSystemSkillProvider`
 * whenever settings change so newly enabled roots appear without restarting.
 */
export class SkillSourcesConfig extends Service {
  static Config = z.object({
    includeCodexSkills: z.boolean().default(true).volatile(),
    includeClaudeSkills: z.boolean().default(true).volatile(),
    extraSkillDirs: z.array(z.string()).default([]).volatile(),
  })

  private readonly listeners = new Set<() => void>()

  /**
   * @param ctx - Host context registering `ctx.skillSources`.
   * @param config - live volatile preference fields persisted via `ctx.settings`.
   */
  constructor(ctx: Context, private readonly config: SkillSourcesPluginConfig) {
    super(ctx, 'skillSources')
    ctx.effect(() => {
      const disposeUpdate = ctx.on('internal/update', () => {
        for (const listener of this.listeners) listener()
      })
      return () => {
        disposeUpdate()
        this.listeners.clear()
      }
    }, 'skill-sources: live invalidation bridge')
  }

  /**
   * Resolve the ordered deduplicated list of active extra skill root directories.
   * @param home - optional home directory override for deterministic tests.
   * @returns absolute directory paths to include alongside built-in roots.
   */
  extraDirs(home: string = homedir()): string[] {
    const dirs: string[] = []
    const seen = new Set<string>()
    const add = (candidate: string | undefined, requireExists: boolean): void => {
      if (candidate === undefined || seen.has(candidate)) return
      if (requireExists && !isReadableDirectory(candidate)) return
      seen.add(candidate)
      dirs.push(candidate)
    }
    if (this.config.includeCodexSkills.get()) {
      add(resolve(join(home, '.codex', 'skills')), true)
    }
    if (this.config.includeClaudeSkills.get()) {
      add(resolve(join(home, '.claude', 'skills')), true)
    }
    for (const raw of this.config.extraSkillDirs.get()) {
      add(expandSkillDirectoryPath(raw, home), false)
    }
    return dirs
  }

  /**
   * Subscribe to live changes in cross-tool skill source settings.
   * @param listener - callback invoked after any skill source field updates.
   * @returns unsubscribe handle.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

export const name = 'skill-sources'
export default SkillSourcesConfig
