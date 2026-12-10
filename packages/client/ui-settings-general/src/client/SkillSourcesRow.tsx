/** General Settings controls for cross-tool skill directories (Codex, Claude Code, and extra paths). */
import { useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SkillSourcesRow.module.css'

/** Host settings namespace backing cross-tool skill roots. */
export const SKILL_SOURCES_NS = 'skill-sources'

/** Persisted fields of the `skill-sources` settings section. */
export interface SkillSourcesSettings {
  readonly includeCodexSkills?: boolean
  readonly includeClaudeSkills?: boolean
  readonly extraSkillDirs?: readonly string[]
}

/** Injected face for {@link SkillSourcesRow}. */
export interface SkillSourcesRowInjected {
  hooks: {
    skillSources: ObservableSnapshot<ReturnType<ConfigForm<SkillSourcesSettings>['getSnapshot']>>
  }
  setField: <K extends keyof SkillSourcesSettings>(key: K, value: SkillSourcesSettings[K]) => Promise<boolean>
}

/**
 * Render toggles for Codex/Claude skill roots plus an editable list of extra skill directories.
 * @param props - reactive settings snapshot, writer, and localized copy helper.
 * @returns the Skill Sources preference block, or null while unavailable.
 */
export function SkillSourcesRow({
  useSkillSources, setField, t,
}: PropsRuntime<'settings.general.group.data.item'> & PropsLocale<'settings'> & InjectFace<SkillSourcesRowInjected>) {
  const snapshot = useSkillSources(s => s)
  const [draftDir, setDraftDir] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  if (snapshot.status !== 'ready') return null
  const value = snapshot.value ?? {}
  const includeCodex = value.includeCodexSkills ?? true
  const includeClaude = value.includeClaudeSkills ?? true
  const extraDirs = value.extraSkillDirs ?? []
  const disabled = !snapshot.writable || busy

  const commit = async <K extends keyof SkillSourcesSettings>(key: K, next: SkillSourcesSettings[K]): Promise<void> => {
    setFailed(false)
    setBusy(true)
    try {
      const ok = await setField(key, next)
      if (!ok) setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  const addExtraDir = (): void => {
    const trimmed = draftDir.trim()
    if (trimmed === '' || extraDirs.includes(trimmed)) {
      setDraftDir('')
      return
    }
    setDraftDir('')
    void commit('extraSkillDirs', [...extraDirs, trimmed])
  }

  return (
    <div className={css.group}>
      <div className={css.row}>
        <div className={css.copy}>
          <div className={css.title}>{t('skillSources.codex.title')}</div>
          <div className={css.description}>{t('skillSources.codex.description')}</div>
        </div>
        <Switch
          checked={includeCodex}
          disabled={disabled}
          label={t('skillSources.codex.title')}
          onChange={(checked) => { void commit('includeCodexSkills', checked) }}
        />
      </div>

      <div className={css.row}>
        <div className={css.copy}>
          <div className={css.title}>{t('skillSources.claude.title')}</div>
          <div className={css.description}>{t('skillSources.claude.description')}</div>
        </div>
        <Switch
          checked={includeClaude}
          disabled={disabled}
          label={t('skillSources.claude.title')}
          onChange={(checked) => { void commit('includeClaudeSkills', checked) }}
        />
      </div>

      <div className={css.extraSection}>
        <div className={css.copy}>
          <div className={css.title}>{t('skillSources.extra.title')}</div>
          <div className={css.description}>{t('skillSources.extra.description')}</div>
        </div>
        <div className={css.addRow}>
          <input
            type="text"
            className={css.input}
            value={draftDir}
            disabled={disabled}
            placeholder={t('skillSources.extra.placeholder')}
            aria-label={t('skillSources.extra.title')}
            onChange={(e) => { setDraftDir(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                addExtraDir()
              }
            }}
          />
          <Button size="sm" variant="outline" disabled={disabled || draftDir.trim() === ''} onClick={addExtraDir}>
            {t('skillSources.extra.add')}
          </Button>
        </div>
        {extraDirs.length > 0 && (
          <ul className={css.dirList}>
            {extraDirs.map(dir => (
              <li key={dir} className={css.dirItem}>
                <span className={css.dirPath} title={dir}>{dir}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => { void commit('extraSkillDirs', extraDirs.filter(item => item !== dir)) }}
                >
                  {t('skillSources.extra.remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {failed && <div className={css.error} role="alert">{t('skillSources.error')}</div>}
    </div>
  )
}
