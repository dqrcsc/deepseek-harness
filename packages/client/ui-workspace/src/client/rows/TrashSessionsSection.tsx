/**
 * Settings section for inspecting, restoring, and permanently deleting trashed Sessions,
 * grouped by Workspace.
 */
import { useCallback, useMemo, useState } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconTrashOutlineRegular,
  IconTriangleRightFillRegular,
  IconUnarchiveOutlineRegular,
  relativeTime,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { deriveTrashGroups, type SessionNode } from '../tree.ts'
import css from './TrashSessionsSection.module.css'

/** Injected trash lifecycle callbacks for {@link TrashSessionsSection}. */
export interface TrashSessionsSectionInjected {
  /** Restore one trashed Session back to normal visibility. */
  readonly restoreSession: (sessionId: SessionId) => void
  /** Open the destructive confirmation dialog to permanently delete one trashed Session. */
  readonly requestDeleteSession: (sessionId: SessionId, displayTitle: string) => void
  /** Open the destructive confirmation dialog to permanently empty all trashed Sessions. */
  readonly requestEmptyTrash: (count: number) => void
}

/** Composed props for {@link TrashSessionsSection}. */
export type TrashSessionsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'workspace'>
  & InjectFace<TrashSessionsSectionInjected>

/**
 * Decorative navigation icon for the Trash Settings section.
 * @param props - Settings nav icon dimensions.
 * @returns Trash glyph.
 */
export function TrashSectionIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <IconTrashOutlineRegular size={size} />
}

function sessionDisplayTitle(node: SessionNode, t: TrashSessionsSectionProps['t']): string {
  return node.blank ? t('session.new') : (node.title || t('session.untitled'))
}

function timeLabel(updatedAt: number, now: number, t: TrashSessionsSectionProps['t']): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
}

function TrashSessionRow({
  node,
  now,
  useSessionAccess,
  restoreSession,
  requestDeleteSession,
  t,
}: {
  readonly node: SessionNode
  readonly now: number
  readonly useSessionAccess: TrashSessionsSectionProps['useSessionAccess']
  readonly restoreSession: TrashSessionsSectionInjected['restoreSession']
  readonly requestDeleteSession: TrashSessionsSectionInjected['requestDeleteSession']
  readonly t: TrashSessionsSectionProps['t']
}) {
  const canRestore = useSessionAccess(node.id, 'workspace/restoreSession')
  const canDelete = useSessionAccess(node.id, 'session/delete')
  const title = sessionDisplayTitle(node, t)
  const handleRestore = useCallback(() => { restoreSession(node.id) }, [node.id, restoreSession])
  const handleDelete = useCallback(() => { requestDeleteSession(node.id, title) }, [node.id, requestDeleteSession, title])
  const restoreIcon = useMemo(() => <IconUnarchiveOutlineRegular size={14} />, [])

  return (
    <div className={css.row} role="treeitem" aria-selected={false} data-trash-session-id={node.id}>
      <div className={css.rowMain}>
        <span className={css.rowTitle} title={title}>{title}</span>
        <span className={css.rowMeta}>{timeLabel(node.updatedAt, now, t)}</span>
      </div>
      {(canRestore || canDelete) && (
        <div className={css.rowActions}>
          {canRestore && (
            <Button
              size="sm"
              variant="outline"
              aria-label={t('menu.restoreSession')}
              icon={restoreIcon}
              onClick={handleRestore}
            >
              {t('actions.restore')}
            </Button>
          )}
          {canDelete && (
            <Tooltip label={t('actions.deletePermanently')} side="top" delayMs={500} portal>
              <button
                type="button"
                className={css.deleteBtn}
                aria-label={t('menu.deletePermanently')}
                onClick={handleDelete}
              >
                <IconTrashOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Render the Workspace-grouped Trash manager inside Settings with per-Session restore,
 * permanent deletion, and Empty Trash actions.
 * @param props - standard Settings section hooks, Workspace/Session stores, and trash callbacks.
 * @returns Settings Trash section markup.
 */
export function TrashSessionsSection({
  useSessions,
  useWorkspaces,
  useSessionStatus,
  useSessionAccess,
  restoreSession,
  requestDeleteSession,
  requestEmptyTrash,
  t,
}: TrashSessionsSectionProps) {
  const list = useSessions(s => s)
  const storedWorkspaces = useWorkspaces(s => s.items)
  const trashedSessionIds = useWorkspaces(s => s.trashedSessionIds)
  const statuses = useSessionStatus(s => s)
  const defaultWorkspaceName = t('workspace.defaultName')
  const workspaces = useMemo(
    () => storedWorkspaces.map(workspace => ({
      ...workspace,
      title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
    })),
    [storedWorkspaces, defaultWorkspaceName],
  )
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set())

  const groups = useMemo(
    () => deriveTrashGroups(list, workspaces, trashedSessionIds, statuses, collapsedProjects),
    [collapsedProjects, list, statuses, trashedSessionIds, workspaces],
  )

  const trashCount = useMemo(
    () => groups.reduce((sum, group) => sum + group.sessionCount, 0),
    [groups],
  )
  const handleEmptyTrash = useCallback(() => {
    requestEmptyTrash(trashCount)
  }, [requestEmptyTrash, trashCount])

  const toggleGroup = (key: string): void => {
    setCollapsedProjects((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const now = Date.now()

  return (
    <section className={css.section} data-settings-trash-section="">
      <header className={css.header}>
        <div className={css.titleGroup}>
          <h2 className={css.title}>{t('trash.label')}</h2>
          {trashCount > 0 && <span className={css.countBadge}>{trashCount}</span>}
        </div>
        {trashCount > 0 && (
          <Button
            size="sm"
            variant="outline"
            className={css.emptyButton}
            data-trash-empty-action=""
            onClick={handleEmptyTrash}
          >
            {t('trash.emptyAction')}
          </Button>
        )}
      </header>

      {groups.length === 0 ? (
        <div className={css.emptyState} data-trash-empty="">
          <IconTrashOutlineRegular size={22} className={css.emptyIcon} />
          <p className={css.emptyText}>{t('empty.noneTrashed')}</p>
        </div>
      ) : (
        <div className={css.groups} role="tree" aria-label={t('trash.label')}>
          {groups.map((group) => {
            const label = group.workspaceId === undefined ? t('group.ungrouped') : group.label
            return (
              <div key={group.key} className={css.groupCard}>
                <button
                  type="button"
                  className={css.groupHeader}
                  aria-expanded={group.expanded}
                  onClick={() => { toggleGroup(group.key) }}
                >
                  <span className={css.groupChevron}>
                    <IconTriangleRightFillRegular className={clsx(css.arrow, group.expanded && css.arrowOpen)} />
                  </span>
                  <span className={css.groupFolder}>
                    {group.expanded ? <IconFolderOpenRegular size={15} /> : <IconFolderCloseRegular size={15} />}
                  </span>
                  <span className={css.groupTitle}>{label}</span>
                  <span className={css.groupCount}>{group.sessionCount}</span>
                </button>
                {group.expanded && (
                  <div className={css.groupRows} role="group">
                    {group.sessions.map(node => (
                      <TrashSessionRow
                        key={node.id}
                        node={node}
                        now={now}
                        useSessionAccess={useSessionAccess}
                        restoreSession={restoreSession}
                        requestDeleteSession={requestDeleteSession}
                        t={t}
                      />
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
