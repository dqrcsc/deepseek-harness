/** Business-owned mappings into the keyed Workspace Toast slot. */
import type { Context } from '@deepseek-ai/cordis'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RowToastActions, WorkspaceViewStoreHandle } from '../contract/slots.ts'
import type { ArchiveToastInjected, ToastDisplayInjected } from '../contract/toast.ts'
import { ArchiveToastEntry, ToastEntry, WorkspaceToast } from './Toast.tsx'

/** Register notice presentations with their business-owned display fields and actions.
 * @param ctx - Workspace plugin context.
 * @param viewStore - Viewing store, read only by archive notices.
 * @param actions - Archive and source-opening callbacks.
 */
export function registerToasts(
  ctx: Context,
  viewStore: WorkspaceViewStoreHandle,
  actions: Pick<RowToastActions, 'undoArchive' | 'showArchived' | 'undoTrash' | 'showTrash' | 'openForkSource'>,
): void {
  // One mapping serves every archive notice: a single Session offers undo, while a Workspace
  // archive reports only its count because each Session is restored individually.
  const archiveInjected = (): ArchiveToastInjected => ({
    display: (notice, t, dismiss) => {
      switch (notice.kind) {
        case 'archived':
        case 'stoppedAndArchived':
          return {
            text: notice.message ?? t(`toast.${notice.kind}`), tone: notice.tone ?? 'success', holdMs: 6000,
            actions: [{ label: t('toast.archivedUndo'), onClick: () => { dismiss(); actions.undoArchive(notice.sessionId) } }],
          }
        case 'workspaceSessionsArchived':
          return {
            text: t(notice.count === 1 ? 'toast.workspaceSessionsArchived.one' : 'toast.workspaceSessionsArchived.other', { n: notice.count }),
            tone: 'success', holdMs: 6000,
          }
        /* v8 ignore next 2 -- closed-union backstop. */
        default:
          return assertNever(notice, 'archive notice')
      }
    },
    filterAction: (notice, t, dismiss) => ({
      prefix: t(notice.kind === 'workspaceSessionsArchived' ? 'toast.workspaceSessionsArchivedFilter' : 'toast.archivedOr'),
      label: t('toast.archivedFilter'),
      onClick: () => { dismiss(); actions.showArchived() },
    }),
  })
  ctx.slots.registerFactory({ name: 'workspace.toast.content', scope: 'root' }, WorkspaceToast)
  ctx.slots.inject('workspace.toast', function* () {
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'readingFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'readingFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.readingFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'readingFailed'>>)

    yield ctx.slots.register({
      name: 'workspace.toast', key: 'sessionIdCopied', locale: 'workspace',
      inject: (): ToastDisplayInjected<'sessionIdCopied'> => ({
        display: (_notice, t) => ({ text: t('toast.sessionIdCopied'), tone: 'success' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'sessionIdCopied'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'sessionIdCopyFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'sessionIdCopyFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.sessionIdCopyFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'sessionIdCopyFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'pinFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'pinFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.pinFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'pinFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'unpinFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'unpinFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.unpinFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'unpinFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'archivedNotOpenable', locale: 'workspace',
      inject: (): ToastDisplayInjected<'archivedNotOpenable'> => ({
        display: (_notice, t) => ({ text: t('toast.archivedNotOpenable'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'archivedNotOpenable'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'defaultWorkspaceFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'defaultWorkspaceFailed'> => ({
        display: (_notice, t) => ({ text: t('defaultWorkspace.failed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'defaultWorkspaceFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'shortcutForkFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'shortcutForkFailed'> => ({
        display: (notice, t) => ({
          text: t(notice.reason === 'unavailable' ? 'shortcut.noCompletedTurn' : 'shortcut.forkFailed'), tone: 'plain',
        }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'shortcutForkFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'createFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'createFailed'> => ({
        display: (notice, t) => ({ text: t('toast.createFailed', { message: notice.message }), tone: 'warning', holdMs: 6000 }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'createFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'forkRequiresOpen', locale: 'workspace',
      inject: (): ToastDisplayInjected<'forkRequiresOpen'> => ({
        display: (notice, t, dismiss) => ({
          text: t('toast.forkRequiresOpen'), tone: 'warning', holdMs: 6000,
          actions: [{ label: t('toast.openForkSource'), onClick: () => { dismiss(); actions.openForkSource(notice.sessionId) } }],
        }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'forkRequiresOpen'>>)
    for (const key of ['archived', 'stoppedAndArchived', 'workspaceSessionsArchived'] as const) {
      yield ctx.slots.register({
        name: 'workspace.toast', key, locale: 'workspace', store: viewStore, inject: archiveInjected,
      }, ArchiveToastEntry)
    }
    for (const key of ['trashed', 'stoppedAndTrashed'] as const) {
      yield ctx.slots.register({
        name: 'workspace.toast', key, locale: 'workspace',
        inject: (): ToastDisplayInjected<typeof key> => ({
          display: (notice, t, dismiss) => ({
            text: t(`toast.${notice.kind}`), tone: 'success', holdMs: 6000,
            actions: [
              { label: t('toast.archivedUndo'), onClick: () => { dismiss(); actions.undoTrash(notice.sessionId) } },
              { prefix: t('toast.archivedOr'), label: t('toast.viewTrash'), onClick: () => { dismiss(); actions.showTrash() } },
            ],
          }),
        }),
      }, ToastEntry<PropsRuntime<'workspace.toast', typeof key>>)
    }
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'trashedNotOpenable', locale: 'workspace',
      inject: (): ToastDisplayInjected<'trashedNotOpenable'> => ({
        display: (_notice, t) => ({ text: t('toast.trashedNotOpenable'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'trashedNotOpenable'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'trashFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'trashFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.trashFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'trashFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'restoreFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'restoreFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.restoreFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'restoreFailed'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'sessionDeleted', locale: 'workspace',
      inject: (): ToastDisplayInjected<'sessionDeleted'> => ({
        display: (_notice, t) => ({ text: t('toast.sessionDeleted'), tone: 'success' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'sessionDeleted'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'trashEmptied', locale: 'workspace',
      inject: (): ToastDisplayInjected<'trashEmptied'> => ({
        display: (notice, t) => ({
          text: notice.failedCount > 0
            ? t('toast.trashEmptiedPartial', { deleted: notice.deletedCount, failed: notice.failedCount })
            : t('toast.trashEmptied', { deleted: notice.deletedCount }),
          tone: notice.failedCount > 0 ? 'warning' : 'success',
          holdMs: 6000,
        }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'trashEmptied'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'workspaceSessionsActive', locale: 'workspace',
      inject: (): ToastDisplayInjected<'workspaceSessionsActive'> => ({
        display: (notice, t) => ({
          text: t(notice.count === 1 ? 'toast.workspaceSessionsActive.one' : 'toast.workspaceSessionsActive.other',
            { n: notice.count }),
          tone: 'warning', holdMs: 6000,
        }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'workspaceSessionsActive'>>)
    yield ctx.slots.register({
      name: 'workspace.toast', key: 'workspaceSessionsArchiveFailed', locale: 'workspace',
      inject: (): ToastDisplayInjected<'workspaceSessionsArchiveFailed'> => ({
        display: (_notice, t) => ({ text: t('toast.workspaceSessionsArchiveFailed'), tone: 'warning' }),
      }),
    }, ToastEntry<PropsRuntime<'workspace.toast', 'workspaceSessionsArchiveFailed'>>)
  })
}
