/**
 * On-demand human-reviewed Memory Tidy modal calling authenticated
 * `/api/memory.tidyAnalyze` and `/api/memory.tidyApply`.
 */
import { useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryId, MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-memory/client'
import type { NS } from './locales.ts'
import css from './MemoryTidyModal.module.css'

/** One proposal returned by `/api/memory.tidyAnalyze`. */
export interface ClientMemoryTidyProposal {
  readonly id: string
  readonly kind: 'merge' | 'conflict' | 'archive'
  readonly scope: MemoryScope
  readonly sourceIds: readonly MemoryId[]
  readonly sourceItems: readonly MemoryRecord[]
  readonly mergedContent?: string
  readonly reason: string
}

/** Props for {@link MemoryTidyModal}. */
export interface MemoryTidyModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onApplied: () => Promise<void>
  readonly t: PropsLocale<typeof NS>['t']
}

interface ProposalState {
  checked: boolean
  mergedText: string
  conflictKeepId: MemoryId | undefined
  archiveMode: 'pause' | 'delete'
}

function apiUrl(path: string): string {
  const base = typeof document !== 'undefined' ? document.baseURI : 'http://127.0.0.1/'
  return new URL(path, base).toString()
}

/**
 * Interactive review modal for deduplicating, resolving conflicts, and archiving stale memories.
 * Never mutates memories until the user explicitly confirms selected proposals.
 * @param props - modal open flag, close handler, post-apply refresh callback, and locale helper.
 * @returns modal element.
 */
export function MemoryTidyModal({ open, onClose, onApplied, t }: MemoryTidyModalProps) {
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [proposals, setProposals] = useState<readonly ClientMemoryTidyProposal[]>([])
  const [drafts, setDrafts] = useState<Record<string, ProposalState>>({})
  const [summaryNote, setSummaryNote] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let active = true
    setLoading(true)
    setError(null)
    setSummaryNote(null)
    void fetch(apiUrl('api/memory.tidyAnalyze'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
      .then(async (res) => {
        const data = (await res.json()) as { readonly proposals?: ClientMemoryTidyProposal[]; readonly error?: string }
        if (!active) return
        if (!res.ok) {
          setError(data.error ?? t('tidy.analyzeFailed'))
          return
        }
        const list: readonly ClientMemoryTidyProposal[] = Array.isArray(data.proposals) ? data.proposals : []
        setProposals(list)
        const initial: Record<string, ProposalState> = {}
        for (const item of list) {
          initial[item.id] = {
            checked: item.kind === 'merge',
            mergedText: item.mergedContent ?? item.sourceItems[0]?.content ?? '',
            conflictKeepId: item.sourceItems[0]?.id,
            archiveMode: 'pause',
          }
        }
        setDrafts(initial)
      })
      .catch((err: unknown) => {
        if (!active) return
        setError(err instanceof Error ? err.message : t('tidy.analyzeFailed'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [open, t])

  const selectedCount = proposals.filter(item => drafts[item.id]?.checked === true).length

  const updateDraft = (id: string, patch: Partial<ProposalState>): void => {
    setDrafts((prev) => {
      const current = prev[id]
      if (current === undefined) return prev
      return { ...prev, [id]: { ...current, ...patch } }
    })
  }

  const handleApply = async (): Promise<void> => {
    if (applying || selectedCount === 0) return
    const decisions: unknown[] = []
    for (const proposal of proposals) {
      const state = drafts[proposal.id]
      if (state === undefined || !state.checked) continue
      switch (proposal.kind) {
        case 'merge': {
          const keepId = proposal.sourceIds[0]
          if (keepId === undefined) continue
          decisions.push({
            kind: 'merge',
            keepId,
            dropIds: proposal.sourceIds.slice(1),
            mergedContent: state.mergedText,
          })
          break
        }
        case 'conflict': {
          const keepId = state.conflictKeepId ?? proposal.sourceIds[0]
          const dropId = proposal.sourceIds.find(id => id !== keepId)
          if (keepId === undefined || dropId === undefined) continue
          decisions.push({ kind: 'conflict', keepId, dropId })
          break
        }
        case 'archive': {
          const targetId = proposal.sourceIds[0]
          if (targetId === undefined) continue
          decisions.push({ kind: 'archive', id: targetId, mode: state.archiveMode })
          break
        }
      }
    }
    if (decisions.length === 0) return

    setApplying(true)
    setError(null)
    try {
      const res = await fetch(apiUrl('api/memory.tidyApply'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisions }),
      })
      const data = (await res.json()) as {
        readonly merged?: number
        readonly resolvedConflicts?: number
        readonly archived?: number
        readonly error?: string
      }
      if (!res.ok) {
        setError(data.error ?? t('tidy.applyFailed'))
        return
      }
      await onApplied()
      setSummaryNote(t('tidy.appliedSummary', {
        merged: data.merged ?? 0,
        conflicts: data.resolvedConflicts ?? 0,
        archived: data.archived ?? 0,
      }))
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('tidy.applyFailed'))
    } finally {
      setApplying(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeLabel={t('action.cancel')}
      {...(css.dialog === undefined ? {} : { className: css.dialog })}
      title={t('tidy.title')}
      footer={(
        <>
          <Button variant="outline" disabled={applying} onClick={onClose}>{t('action.cancel')}</Button>
          <Button
            variant="primary"
            disabled={loading || applying || selectedCount === 0}
            onClick={() => { void handleApply() }}
          >
            {t('tidy.apply', { count: selectedCount })}
          </Button>
        </>
      )}
    >
      <div className={css.body}>
        <p className={css.hint}>{t('tidy.hint')}</p>
        {error !== null && <div className={css.error} role="alert">{error}</div>}
        {summaryNote !== null && <div className={css.hint} role="status">{summaryNote}</div>}
        {loading ? (
          <p className={css.empty}>{t('tidy.analyzing')}</p>
        ) : proposals.length === 0 ? (
          <p className={css.empty}>{t('tidy.clean')}</p>
        ) : (
          <div className={css.list}>
            {proposals.map((proposal) => {
              const state = drafts[proposal.id]
              if (state === undefined) return null
              return (
                <article key={proposal.id} className={css.card} data-tidy-proposal={proposal.kind}>
                  <label className={css.cardHeader}>
                    <input
                      type="checkbox"
                      checked={state.checked}
                      onChange={(e) => { updateDraft(proposal.id, { checked: e.target.checked }) }}
                    />
                    <span className={css.kindBadge}>
                      {proposal.kind === 'merge'
                        ? t('tidy.kind.merge')
                        : proposal.kind === 'conflict'
                          ? t('tidy.kind.conflict')
                          : t('tidy.kind.archive')}
                    </span>
                  </label>
                  {proposal.kind === 'merge' && (
                    <>
                      <ul className={css.sourceList}>
                        {proposal.sourceItems.map(item => (
                          <li key={item.id} className={css.sourceItem}>{item.content}</li>
                        ))}
                      </ul>
                      <textarea
                        className={css.mergeInput}
                        value={state.mergedText}
                        onChange={(e) => { updateDraft(proposal.id, { mergedText: e.target.value }) }}
                      />
                    </>
                  )}
                  {proposal.kind === 'conflict' && (
                    <div className={css.choiceGroup}>
                      {proposal.sourceItems.map(item => (
                        <label key={item.id} className={css.choiceRow}>
                          <input
                            type="radio"
                            name={`conflict-${proposal.id}`}
                            checked={state.conflictKeepId === item.id}
                            onChange={() => { updateDraft(proposal.id, { conflictKeepId: item.id, checked: true }) }}
                          />
                          <span className={css.choiceText}>{item.content}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  {proposal.kind === 'archive' && (
                    <div className={css.archiveBlock}>
                      <p className={css.sourceItem}>{proposal.sourceItems[0]?.content}</p>
                      <div className={css.archiveModes}>
                        <label className={css.modeOption}>
                          <input
                            type="radio"
                            name={`archive-${proposal.id}`}
                            checked={state.archiveMode === 'pause'}
                            onChange={() => { updateDraft(proposal.id, { archiveMode: 'pause', checked: true }) }}
                          />
                          <span>{t('tidy.mode.pause')}</span>
                        </label>
                        <label className={css.modeOption}>
                          <input
                            type="radio"
                            name={`archive-${proposal.id}`}
                            checked={state.archiveMode === 'delete'}
                            onChange={() => { updateDraft(proposal.id, { archiveMode: 'delete', checked: true }) }}
                          />
                          <span>{t('tidy.mode.delete')}</span>
                        </label>
                      </div>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}
