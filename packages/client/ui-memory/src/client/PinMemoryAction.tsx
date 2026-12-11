/**
 * Assistant-message footer action (`conversation.chat.assistant-actions`) allowing
 * users to pin a high-value conclusion or highlighted excerpt directly into Memory.
 */
import { useState } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconPinOutlineRegular,
  Modal,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { MemoryCategory, MemoryCreateRequest, MemoryScope } from '@deepseek-ai/dsh-memory/client'
import type { MemoryActionOutcome } from './catalog-source.ts'
import type { NS } from './locales.ts'
import css from './PinMemoryAction.module.css'

/** Injected creation callback for {@link PinMemoryAction}. */
export interface PinMemoryActionInjected {
  readonly onCreateEntry: (request: MemoryCreateRequest) => Promise<MemoryActionOutcome>
}

/** Composed props for the `conversation.chat.assistant-actions` pin-to-memory button. */
export type PinMemoryActionProps =
  PropsRuntime<'conversation.chat.assistant-actions'>
  & InjectFace<PinMemoryActionInjected>
  & PropsLocale<typeof NS>

const CATEGORIES: readonly MemoryCategory[] = ['fact', 'preference', 'workflow', 'constraint', 'profile']
const MAX_PREFILL_CHARS = 500

function summarizeExcerpt(raw: string): string {
  const compact = raw.replace(/\s+/gu, ' ').trim()
  if (compact.length <= MAX_PREFILL_CHARS) return compact
  return `${compact.slice(0, MAX_PREFILL_CHARS - 1)}…`
}

/**
 * Icon button seated beside Copy & Branch on finalized assistant replies to save
 * selected text or reply conclusions directly into durable Memory.
 * @param props - message identity, session chat/workspace hooks, create callback, and locale helper.
 * @returns toolbar icon button plus save modal when open.
 */
export function PinMemoryAction({
  messageId,
  sessionId,
  useChat,
  useSessions,
  onCreateEntry,
  t,
}: PinMemoryActionProps) {
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [category, setCategory] = useState<MemoryCategory>('fact')
  const [scopeKind, setScopeKind] = useState<'workspace' | 'global'>('workspace')
  const [pinned, setPinned] = useState(false)

  const workspacePath = useSessions(snapshot => snapshot.byId[sessionId]?.cwd ?? '')
  const messageText = useChat((snapshot) => {
    const match = snapshot.legacy.nodes.find(
      node => node.kind === 'assistant' && node.messageId === messageId,
    )
    if (match === undefined || match.kind !== 'assistant') return ''
    return match.blocks
      .filter((block): block is { kind: 'text'; text: string } => block.kind === 'text')
      .map(block => block.text)
      .join('\n')
      .trim()
  })

  const openModal = (): void => {
    const selection = typeof window === 'undefined' ? '' : (window.getSelection()?.toString().trim() ?? '')
    setContent(summarizeExcerpt(selection !== '' ? selection : messageText))
    setScopeKind(workspacePath !== '' ? 'workspace' : 'global')
    setError(null)
    setOpen(true)
  }

  const handleSave = async (): Promise<void> => {
    const trimmed = content.trim()
    if (trimmed === '' || saving) return
    const scope: MemoryScope = scopeKind === 'workspace' && workspacePath !== ''
      ? { kind: 'workspace', workspacePath }
      : { kind: 'global' }
    setSaving(true)
    setError(null)
    const result = await onCreateEntry({
      content: trimmed,
      category,
      scope,
      pinned,
      source: { kind: 'user' },
    })
    setSaving(false)
    if (!result.ok) {
      setError(t(result.errorKey))
      return
    }
    setOpen(false)
    setSaved(true)
    window.setTimeout(() => { setSaved(false) }, 2_000)
  }

  return (
    <>
      <Tooltip label={saved ? t('pinAction.saved') : t('pinAction.tooltip')} side="bottom">
        <button
          type="button"
          className={css.action}
          aria-label={saved ? t('pinAction.saved') : t('pinAction.tooltip')}
          data-pin-memory-action={messageId}
          data-action-ongoing={open ? '' : undefined}
          onClick={openModal}
        >
          {saved ? <IconCheckOutlineRegular /> : <IconPinOutlineRegular />}
        </button>
      </Tooltip>
      {open && (
        <Modal
          open={open}
          onClose={() => { if (!saving) setOpen(false) }}
          closeLabel={t('action.cancel')}
          {...(css.dialog === undefined ? {} : { className: css.dialog })}
          title={t('pinAction.modalTitle')}
          footer={(
            <>
              <Button variant="outline" disabled={saving} onClick={() => { setOpen(false) }}>
                {t('action.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={saving || content.trim() === ''}
                onClick={() => { void handleSave() }}
              >
                {t('action.save')}
              </Button>
            </>
          )}
        >
          <div className={css.form}>
            {error !== null && <div className={css.error} role="alert">{error}</div>}
            <label className={css.field}>
              <span className={css.label}>{t('form.contentLabel')}</span>
              <textarea
                className={css.textarea}
                value={content}
                disabled={saving}
                onChange={(e) => { setContent(e.target.value); setError(null) }}
              />
            </label>
            <div className={css.row}>
              <label className={css.field}>
                <span className={css.label}>{t('form.categoryLabel')}</span>
                <select
                  className={css.select}
                  value={category}
                  disabled={saving}
                  onChange={(e) => { setCategory(e.target.value as MemoryCategory) }}
                >
                  {CATEGORIES.map(cat => (
                    <option key={cat} value={cat}>{t(`category.${cat}`)}</option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>{t('form.scopeLabel')}</span>
                <select
                  className={css.select}
                  value={scopeKind}
                  disabled={saving || workspacePath === ''}
                  onChange={(e) => { setScopeKind(e.target.value as 'workspace' | 'global') }}
                >
                  {workspacePath !== '' && <option value="workspace">{t('form.scopeWorkspace')}</option>}
                  <option value="global">{t('form.scopeGlobal')}</option>
                </select>
              </label>
            </div>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={pinned}
                disabled={saving}
                onChange={(e) => { setPinned(e.target.checked) }}
              />
              <span>{t('form.pinLabel')}</span>
            </label>
          </div>
        </Modal>
      )}
    </>
  )
}
