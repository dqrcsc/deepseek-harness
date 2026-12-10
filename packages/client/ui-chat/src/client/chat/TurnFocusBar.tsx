/**
 * Sticky collapsible high-level task progress & semantic Focus bar at the top
 * of ChatView, condensing long multi-tool turns into one glanceable status line.
 */
import { memo, useMemo, useState, type ReactNode } from 'react'
import type { ConversationNode, RunningToolCall, TodoItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { deriveTurnFocus, type TurnFocusStageKind } from './turn-focus.ts'
import css from './TurnFocusBar.module.css'

/** Props for {@link TurnFocusBar}. */
export interface TurnFocusBarProps {
  readonly running: boolean
  readonly todos: readonly TodoItem[] | undefined
  readonly nodes: readonly ConversationNode[]
  readonly runningCalls: readonly RunningToolCall[]
  readonly t: ChatViewSlotProps['t']
}

function stageLabel(stage: TurnFocusStageKind, t: ChatViewSlotProps['t']): string {
  switch (stage) {
    case 'reading': return t('focus.stage.reading')
    case 'analyzing': return t('focus.stage.analyzing')
    case 'authoring': return t('focus.stage.authoring')
    case 'researching': return t('focus.stage.researching')
    case 'planning': return t('focus.stage.planning')
    case 'other': return t('focus.stage.other')
  }
}

/**
 * Render the compact collapsible focus progress bar when an active turn has
 * structured todos or multi-tool activity.
 * @param props - running state, projected todos, materialized nodes, live calls, and locale copy.
 * @returns sticky progress bar or null when idle with nothing to summarize.
 */
export const TurnFocusBar = memo(function TurnFocusBar({
  running, todos, nodes, runningCalls, t,
}: TurnFocusBarProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const summary = useMemo(
    () => deriveTurnFocus({ running, todos, nodes, runningCalls }),
    [running, todos, nodes, runningCalls],
  )
  if (summary === undefined) return null

  const progressBadge = summary.mode === 'todo'
    ? `${String(summary.completedTodos)}/${String(summary.totalTodos)}`
    : t('focus.stageCount', { count: String(summary.stages.length) })

  const activeStageLabel = summary.activeStage === undefined
    ? ''
    : summary.activeStage.latestTarget !== undefined
      ? `${stageLabel(summary.activeStage.stage, t)} · ${summary.activeStage.latestTarget}`
      : stageLabel(summary.activeStage.stage, t)

  const headline = summary.mode === 'todo'
    ? (summary.activeTodo ?? t('focus.allCompleted'))
    : activeStageLabel

  return (
    <section className={css.bar} data-turn-focus-bar="" aria-label={t('focus.ariaLabel')}>
      <button
        type="button"
        className={css.header}
        aria-expanded={expanded}
        onClick={() => { setExpanded(open => !open) }}
      >
        <StateDot state={running ? 'ongoing' : 'done'} />
        <span className={css.progressBadge}>{progressBadge}</span>
        <span className={css.headline}>{headline}</span>
        {summary.totalToolCalls > 0 && (
          <span className={css.toolCount}>
            {t('focus.toolCalls', { count: String(summary.totalToolCalls) })}
          </span>
        )}
        {expanded ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
      </button>

      {expanded && (
        <div className={css.drawer} data-turn-focus-drawer="">
          {summary.todos.length > 0 && (
            <>
              <div className={css.sectionTitle}>{t('focus.checklistTitle')}</div>
              <ul className={css.list}>
                {summary.todos.map(item => (
                  <li
                    key={item.content}
                    className={item.status === 'completed' ? `${css.row} ${css.rowDone}` : css.row}
                    data-focus-todo={item.status}
                  >
                    <StateDot
                      state={item.status === 'completed' ? 'done' : item.status === 'in_progress' ? 'ongoing' : 'idle'}
                    />
                    <span>{item.content}</span>
                  </li>
                ))}
              </ul>
            </>
          )}

          {summary.stages.length > 0 && (
            <>
              <div className={css.sectionTitle}>{t('focus.stagesTitle')}</div>
              <ul className={css.list}>
                {summary.stages.map(group => (
                  <li key={group.id} className={css.row} data-focus-stage={group.stage}>
                    <StateDot state={group.running ? 'ongoing' : group.errorCount > 0 ? 'warning' : 'done'} />
                    <span>{stageLabel(group.stage, t)}</span>
                    {group.latestTarget !== undefined && (
                      <span className={css.targetChip} title={group.latestTarget}>{group.latestTarget}</span>
                    )}
                    <span className={css.rowMeta}>
                      {t('focus.stageCalls', { count: String(group.count) })}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  )
})
