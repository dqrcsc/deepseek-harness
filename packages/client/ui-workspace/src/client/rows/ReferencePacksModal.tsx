/**
 * Modal managing read-only external reference directories (Context Packs)
 * attached to one Workspace via authenticated `/api/workspace.referencePacks`.
 */
import { useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ReferencePacksModal.module.css'

/** One read-only reference directory row returned by the Host API. */
export interface ReferencePackStatusRow {
  readonly id: string
  readonly path: string
  readonly label: string
  readonly description?: string
  readonly readable: boolean
  readonly entryCount: number
  readonly sampleEntries: readonly string[]
}

/** Props for {@link ReferencePacksModal}. */
export interface ReferencePacksModalProps {
  readonly open: boolean
  readonly workspacePath: string
  readonly workspaceTitle: string
  readonly onClose: () => void
  readonly t: PropsLocale<'workspace'>['t']
}

const ROUTE = 'api/workspace.referencePacks'

function endpointUrl(workspacePath?: string): string {
  const base = typeof document !== 'undefined' ? document.baseURI : 'http://127.0.0.1/'
  const url = new URL(ROUTE, base)
  if (workspacePath !== undefined) url.searchParams.set('workspacePath', workspacePath)
  return url.toString()
}

function parseRows(raw: unknown): ReferencePackStatusRow[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is ReferencePackStatusRow => (
    typeof item === 'object' && item !== null
    && typeof (item as Record<string, unknown>).id === 'string'
    && typeof (item as Record<string, unknown>).path === 'string'
    && typeof (item as Record<string, unknown>).label === 'string'
    && typeof (item as Record<string, unknown>).readable === 'boolean'
    && typeof (item as Record<string, unknown>).entryCount === 'number'
    && Array.isArray((item as Record<string, unknown>).sampleEntries)
  ))
}

/**
 * Manage strictly read-only reference libraries attached to one Workspace.
 * @param props - target workspace identity, open state, close callback, and locale helper.
 * @returns modal element when open, or null.
 */
export function ReferencePacksModal({
  open,
  workspacePath,
  workspaceTitle,
  onClose,
  t,
}: ReferencePacksModalProps) {
  const [entries, setEntries] = useState<ReferencePackStatusRow[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pathDraft, setPathDraft] = useState('')
  const [labelDraft, setLabelDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')

  useEffect(() => {
    if (!open || workspacePath === '') return
    let active = true
    setLoading(true)
    setError(null)
    void fetch(endpointUrl(workspacePath), { credentials: 'same-origin' })
      .then(async (res) => {
        const data = (await res.json()) as { readonly entries?: unknown; readonly error?: string }
        if (!active) return
        if (!res.ok) {
          setError(data.error ?? t('refPacks.loadFailed'))
          return
        }
        setEntries(parseRows(data.entries))
      })
      .catch((err: unknown) => {
        if (!active) return
        setError(err instanceof Error ? err.message : t('refPacks.loadFailed'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [open, workspacePath, t])

  const persist = async (
    next: ReadonlyArray<{ readonly id?: string; readonly path: string; readonly label?: string; readonly description?: string }>,
  ): Promise<boolean> => {
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(endpointUrl(), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath, entries: next }),
      })
      const data = (await res.json()) as { readonly entries?: unknown; readonly error?: string }
      if (!res.ok) {
        setError(data.error ?? t('refPacks.saveFailed'))
        return false
      }
      setEntries(parseRows(data.entries))
      return true
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('refPacks.saveFailed'))
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleAdd = async (): Promise<void> => {
    const trimmedPath = pathDraft.trim()
    if (trimmedPath === '' || saving) return
    const payload = [
      ...entries.map(item => ({
        id: item.id,
        path: item.path,
        label: item.label,
        ...(item.description === undefined ? {} : { description: item.description }),
      })),
      {
        path: trimmedPath,
        ...(labelDraft.trim() === '' ? {} : { label: labelDraft.trim() }),
        ...(descDraft.trim() === '' ? {} : { description: descDraft.trim() }),
      },
    ]
    const ok = await persist(payload)
    if (ok) {
      setPathDraft('')
      setLabelDraft('')
      setDescDraft('')
    }
  }

  const handleRemove = async (id: string): Promise<void> => {
    if (saving) return
    const payload = entries
      .filter(item => item.id !== id)
      .map(item => ({
        id: item.id,
        path: item.path,
        label: item.label,
        ...(item.description === undefined ? {} : { description: item.description }),
      }))
    await persist(payload)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeLabel={t('close')}
      {...(css.dialog === undefined ? {} : { className: css.dialog })}
      title={t('refPacks.title', { name: workspaceTitle })}
      footer={<Button variant="outline" onClick={onClose}>{t('close')}</Button>}
    >
      <div className={css.body}>
        <p className={css.readonlyBanner}>{t('refPacks.readonlyHint')}</p>
        {error !== null && <div className={css.error} role="alert">{error}</div>}
        <div className={css.form}>
          <div className={css.formGrid}>
            <label className={css.field}>
              <span className={css.label}>{t('refPacks.pathLabel')}</span>
              <input
                type="text"
                className={css.input}
                placeholder={t('refPacks.pathPlaceholder')}
                value={pathDraft}
                disabled={saving}
                onChange={(e) => { setPathDraft(e.target.value); setError(null) }}
              />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('refPacks.nameLabel')}</span>
              <input
                type="text"
                className={css.input}
                placeholder={t('refPacks.namePlaceholder')}
                value={labelDraft}
                disabled={saving}
                onChange={(e) => { setLabelDraft(e.target.value) }}
              />
            </label>
          </div>
          <label className={css.field}>
            <span className={css.label}>{t('refPacks.descLabel')}</span>
            <input
              type="text"
              className={css.input}
              placeholder={t('refPacks.descPlaceholder')}
              value={descDraft}
              disabled={saving}
              onChange={(e) => { setDescDraft(e.target.value) }}
            />
          </label>
          <div className={css.addRow}>
            <Button
              size="sm"
              variant="primary"
              disabled={saving || pathDraft.trim() === ''}
              onClick={() => { void handleAdd() }}
            >
              {t('refPacks.add')}
            </Button>
          </div>
        </div>
        <div className={css.list}>
          {loading ? (
            <p className={css.empty}>{t('refPacks.loading')}</p>
          ) : entries.length === 0 ? (
            <p className={css.empty}>{t('refPacks.empty')}</p>
          ) : entries.map(item => (
            <div key={item.id} className={css.card} data-reference-pack-id={item.id}>
              <div className={css.cardHeader}>
                <div className={css.cardTitleGroup}>
                  <span className={css.cardTitle}>{item.label}</span>
                  <span className={item.readable ? css.badgeOk : css.badgeWarn}>
                    {item.readable
                      ? t('refPacks.readableCount', { count: item.entryCount })
                      : t('refPacks.unreadable')}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => { void handleRemove(item.id) }}
                >
                  {t('refPacks.remove')}
                </Button>
              </div>
              <div className={css.cardPath}>{item.path}</div>
              {item.description !== undefined && item.description !== '' && (
                <div className={css.cardDesc}>{item.description}</div>
              )}
              {item.sampleEntries.length > 0 && (
                <div className={css.sampleStrip}>
                  {item.sampleEntries.slice(0, 8).map(name => (
                    <span key={name} className={css.sampleChip}>{name}</span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </Modal>
  )
}
