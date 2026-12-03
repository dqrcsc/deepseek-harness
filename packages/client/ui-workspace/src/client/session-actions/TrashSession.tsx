/** Trash-view hover actions (restore & delete permanently) and permanent-deletion confirmation dialog. */
import { useState } from 'react'
import {
  Button, IconTrashOutlineRegular, IconUnarchiveOutlineRegular, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import clsx from 'clsx'
import type {
  SessionDeleteConfirmRequest, SessionDeleteDialogInjected, SessionDeleteDialogProps,
  SessionRowActionProps, TrashSessionInjected,
} from '../contract/slots.ts'
import css from '../rows/Rows.module.css'
import browserCss from '../rows/WorkspaceBrowser.module.css'

/**
 * Hover buttons shown exclusively on trashed Session rows: restore back to normal
 * visibility, and permanently delete with confirmation.
 * @param props - owner share, access Hook, and trash callbacks.
 * @returns the trash row actions, or null on non-trashed rows.
 */
export function TrashSessionRowButton({
  sessionId, displayTitle, useTrashed, useSessionAccess, restoreSession, requestDeleteSession, t,
}: SessionRowActionProps<TrashSessionInjected>) {
  const trashed = useTrashed(set => set.has(sessionId))
  const canRestore = useSessionAccess(sessionId, 'workspace/restoreSession')
  const canDelete = useSessionAccess(sessionId, 'session/delete')
  if (!trashed || (!canRestore && !canDelete)) return null
  return (
    <>
      {canRestore && (
        <Tooltip label={t('actions.restore')} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('menu.restoreSession')}
            onClick={() => { restoreSession(sessionId) }}
          >
            <IconUnarchiveOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
      {canDelete && (
        <Tooltip label={t('actions.deletePermanently')} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={clsx(css.iconButton, browserCss.trashRowDeleteButton)}
            aria-label={t('menu.deletePermanently')}
            onClick={() => { requestDeleteSession(sessionId, displayTitle) }}
          >
            <IconTrashOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    </>
  )
}

/**
 * `shell.overlay` entry for irreversible deletion confirmation: handles both
 * single trashed Session deletion and Empty Trash.
 * @param props - pending delete request hook, settlement, delete/empty callbacks, and locale.
 * @returns the confirmation modal, or null when idle.
 */
export function SessionDeleteDialog({
  useDeleteRequest, settleSessionDelete, deleteSession, emptyTrash, t,
}: SessionDeleteDialogProps) {
  const request = useDeleteRequest(pending => pending)
  if (request === null) return null
  const key = request.mode === 'single' ? `single:${request.sessionId}` : `empty:${String(request.count)}`
  return (
    <DeleteConfirmForm
      key={key}
      request={request}
      deleteSession={deleteSession}
      emptyTrash={emptyTrash}
      onSettle={settleSessionDelete}
      t={t}
    />
  )
}

function DeleteConfirmForm({ request, deleteSession, emptyTrash, onSettle, t }: {
  request: SessionDeleteConfirmRequest
  deleteSession: SessionDeleteDialogInjected['deleteSession']
  emptyTrash: SessionDeleteDialogInjected['emptyTrash']
  onSettle: () => void
  t: SessionDeleteDialogProps['t']
}) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = () => {
    if (deleting) return
    onSettle()
  }
  const confirm = () => {
    setDeleting(true)
    setError(null)
    const run = request.mode === 'single'
      ? deleteSession(request.sessionId)
      : emptyTrash()
    run.then(() => {
      setDeleting(false)
      onSettle()
    }).catch((reason: unknown) => {
      setDeleting(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const title = request.mode === 'single'
    ? t('deleteSession.confirm.title')
    : t('emptyTrash.confirm.title')
  const description = request.mode === 'single'
    ? t('deleteSession.confirm.desc', { title: request.displayTitle })
    : t('emptyTrash.confirm.desc', { n: request.count })
  const actionLabel = request.mode === 'single'
    ? t('deleteSession.confirm.action')
    : t('emptyTrash.confirm.action')
  const pendingLabel = request.mode === 'single'
    ? t('deleteSession.confirm.pending')
    : t('emptyTrash.confirm.pending')

  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={title}
      description={description}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={browserCss.deleteAction}
            disabled={deleting}
            onClick={confirm}
          >
            {actionLabel}
          </Button>
        </>
      )}
    >
      {deleting && <div className={browserCss.deleteStatus} role="status">{pendingLabel}</div>}
      {error !== null && <div className={browserCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}
