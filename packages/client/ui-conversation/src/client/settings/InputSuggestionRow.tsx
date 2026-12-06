/** General Settings row toggling post-turn predictive ghost input suggestions. */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './EnterBehaviorRow.module.css'

/** Registration-side preference face. */
export interface InputSuggestionRowInjected {
  hooks: {
    /** Persisted predictive-suggestion toggle bound as `useInputSuggestion`. */
    inputSuggestion: SnapshotStore<boolean>
  }
  /** Enable or disable post-turn predictive ghost suggestions. */
  setInputSuggestion: (enabled: boolean) => void
}

/** Full Settings-row props. */
export type InputSuggestionRowProps =
  PropsRuntime<'settings.general.group.interaction.item'>
  & PropsLocale<'conversation'>
  & InjectFace<InputSuggestionRowInjected>

/**
 * Render the predictive input suggestion toggle.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
export function InputSuggestionRow({ useInputSuggestion, setInputSuggestion, t }: InputSuggestionRowProps) {
  const enabled = useInputSuggestion(value => value)

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t('settings.inputSuggestion.title')}</div>
        <div className={css.desc}>{t('settings.inputSuggestion.description')}</div>
      </div>
      <Switch
        checked={enabled}
        label={t('settings.inputSuggestion.title')}
        onChange={setInputSuggestion}
      />
    </div>
  )
}
