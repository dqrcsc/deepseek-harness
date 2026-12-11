/**
 * Composer left-toolbar Prompt Templates workbench modal registered into
 * `conversation.input.left`. Provides wide zero-clipping browsing, category
 * filters, pinning, variable highlighting, live fill-in preview, duplication,
 * JSON backup/import, and restoring built-in templates.
 */
import type { Context } from '@deepseek-ai/cordis'
import { useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { Button, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from '../locales.ts'
import {
  deletePromptTemplate,
  duplicatePromptTemplate,
  exportPromptTemplatesJson,
  extractTemplateVariables,
  importPromptTemplatesJson,
  listTemplateCategories,
  loadPromptTemplates,
  renderTemplateBody,
  restoreDefaultPromptTemplates,
  savePromptTemplates,
  sortPromptTemplates,
  togglePromptTemplatePin,
  upsertPromptTemplate,
  type PromptTemplate,
} from './prompt-templates.ts'
import css from './PromptTemplatesButton.module.css'

/** Injected insert callback bound to the active Session's composer. */
export interface PromptTemplatesInjected {
  insertText: (text: string) => void
}

/** Full props of the prompt-templates toolbar control. */
export type PromptTemplatesButtonProps = PropsRuntime<'conversation.input.left'> & PromptTemplatesInjected & PropsLocale<'conversation'>

const FILTER_ALL = '__all__'
const FILTER_PINNED = '__pinned__'

/**
 * Compact composer button opening the prompt template workbench, variable fill-in, and editor modal.
 * @param props - session composer insert handle and localized copy helper.
 * @returns the toolbar button plus modal when open.
 */
export function PromptTemplatesButton({ insertText, t }: PromptTemplatesButtonProps) {
  const [open, setOpen] = useState(false)
  const [templates, setTemplates] = useState<PromptTemplate[]>(() => loadPromptTemplates())
  const [query, setQuery] = useState('')
  const [activeCategory, setActiveCategory] = useState<string>(FILTER_ALL)
  const [filling, setFilling] = useState<PromptTemplate | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<PromptTemplate | null>(null)
  const [statusNote, setStatusNote] = useState<{ readonly kind: 'info' | 'error'; readonly text: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const categories = useMemo(() => listTemplateCategories(templates), [templates])
  const pinnedCount = useMemo(() => templates.filter(item => item.pinned === true).length, [templates])

  const filtered = useMemo(() => {
    const ordered = sortPromptTemplates(templates)
    const q = query.trim().toLowerCase()
    return ordered.filter((item) => {
      if (activeCategory === FILTER_PINNED && item.pinned !== true) return false
      if (activeCategory !== FILTER_ALL && activeCategory !== FILTER_PINNED && item.category.trim() !== activeCategory) {
        return false
      }
      if (q === '') return true
      return item.title.toLowerCase().includes(q)
        || item.category.toLowerCase().includes(q)
        || item.body.toLowerCase().includes(q)
    })
  }, [activeCategory, query, templates])

  const commitTemplates = (next: PromptTemplate[]): void => {
    setTemplates(next)
    savePromptTemplates(next)
  }

  const pickTemplate = (template: PromptTemplate): void => {
    setStatusNote(null)
    const vars = extractTemplateVariables(template.body)
    if (vars.length === 0) {
      insertText(template.body)
      setOpen(false)
      return
    }
    setFilling(template)
    setValues(Object.fromEntries(vars.map(name => [name, ''])))
  }

  const submitFilled = (): void => {
    if (filling === null) return
    insertText(renderTemplateBody(filling.body, values))
    setFilling(null)
    setOpen(false)
  }

  const insertRawFilling = (): void => {
    if (filling === null) return
    insertText(filling.body)
    setFilling(null)
    setOpen(false)
  }

  const handleFillKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      submitFilled()
    }
  }

  const saveEdit = (): void => {
    if (editing === null || editing.title.trim() === '' || editing.body.trim() === '') return
    const next = upsertPromptTemplate(templates, {
      ...editing,
      title: editing.title.trim(),
      category: editing.category.trim() || t('templates.defaultCategory'),
      body: editing.body,
    })
    commitTemplates(next)
    setEditing(null)
    setStatusNote(null)
  }

  const handleExport = (): void => {
    const payload = exportPromptTemplatesJson(templates)
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'reins-prompt-templates.json'
    anchor.click()
    URL.revokeObjectURL(url)
    setStatusNote({ kind: 'info', text: t('templates.exported', { count: templates.length }) })
  }

  const handleImportFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    void file.text().then((raw) => {
      const result = importPromptTemplatesJson(raw, templates)
      if (!result.ok) {
        setStatusNote({ kind: 'error', text: t('templates.importError') })
        return
      }
      commitTemplates(result.templates)
      setStatusNote({ kind: 'info', text: t('templates.imported', { count: result.importedCount }) })
    }).catch((error: unknown) => {
      void error
      setStatusNote({ kind: 'error', text: t('templates.importError') })
    })
  }

  const fillingVars = useMemo(() => (filling === null ? [] : extractTemplateVariables(filling.body)), [filling])
  const fillingPreview = useMemo(
    () => (filling === null ? '' : renderTemplateBody(filling.body, values)),
    [filling, values],
  )
  const editingVars = useMemo(() => (editing === null ? [] : extractTemplateVariables(editing.body)), [editing])

  return (
    <>
      <Tooltip label={t('templates.buttonTooltip')} side="top" delayMs={500} portal>
        <button
          type="button"
          className={css.trigger}
          aria-label={t('templates.button')}
          onClick={() => {
            setTemplates(loadPromptTemplates())
            setFilling(null)
            setEditing(null)
            setStatusNote(null)
            setActiveCategory(FILTER_ALL)
            setOpen(true)
          }}
        >
          <span>{t('templates.button')}</span>
        </button>
      </Tooltip>
      {open && (
        <Modal
          open={open}
          {...(css.dialog === undefined ? {} : { className: css.dialog })}
          {...(css.dialogContent === undefined ? {} : { contentClassName: css.dialogContent })}
          closeLabel={t('templates.cancel')}
          onClose={() => {
            setFilling(null)
            setEditing(null)
            setStatusNote(null)
            setOpen(false)
          }}
          title={filling !== null
            ? filling.title
            : editing !== null
              ? t('templates.editTitle')
              : t('templates.modalTitle')}
        >
          <div className={css.body}>
            {filling !== null ? (
              <div className={css.fillLayout} onKeyDown={handleFillKeyDown}>
                <div className={css.form}>
                  {fillingVars.map(varName => (
                    <label key={varName} className={css.field}>
                      <span className={css.label}>{varName}</span>
                      <input
                        type="text"
                        className={css.input}
                        placeholder={varName}
                        value={values[varName] ?? ''}
                        onChange={(e) => {
                          const val = e.target.value
                          setValues(prev => ({ ...prev, [varName]: val }))
                        }}
                      />
                    </label>
                  ))}
                </div>
                <div className={css.previewBox}>
                  <span className={css.previewHeading}>{t('templates.livePreview')}</span>
                  <pre className={css.livePreviewText}>{fillingPreview}</pre>
                </div>
                <div className={css.footerBar}>
                  <Button size="sm" variant="ghost" onClick={() => { setFilling(null) }}>
                    {t('templates.back')}
                  </Button>
                  <div className={css.footerRight}>
                    <Button size="sm" variant="outline" onClick={insertRawFilling}>
                      {t('templates.insertRaw')}
                    </Button>
                    <Button size="sm" variant="primary" onClick={submitFilled}>
                      {t('templates.insert')}
                    </Button>
                  </div>
                </div>
              </div>
            ) : editing !== null ? (
              <div className={css.form}>
                <div className={css.formRow}>
                  <label className={css.field}>
                    <span className={css.label}>{t('templates.fieldTitle')}</span>
                    <input
                      type="text"
                      className={css.input}
                      value={editing.title}
                      onChange={(e) => { setEditing({ ...editing, title: e.target.value }) }}
                    />
                  </label>
                  <label className={css.field}>
                    <span className={css.label}>{t('templates.fieldCategory')}</span>
                    <input
                      type="text"
                      className={css.input}
                      value={editing.category}
                      onChange={(e) => { setEditing({ ...editing, category: e.target.value }) }}
                    />
                  </label>
                </div>
                <label className={css.field}>
                  <span className={css.label}>{t('templates.fieldBody')}</span>
                  <textarea
                    className={css.textarea}
                    value={editing.body}
                    onChange={(e) => { setEditing({ ...editing, body: e.target.value }) }}
                  />
                </label>
                {editingVars.length > 0 && (
                  <div className={css.varStrip}>
                    {editingVars.map(varName => (
                      <span key={varName} className={css.varChip}>{`{{${varName}}}`}</span>
                    ))}
                  </div>
                )}
                <div className={css.footerBar}>
                  <Button size="sm" variant="ghost" onClick={() => { setEditing(null) }}>
                    {t('templates.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={editing.title.trim() === '' || editing.body.trim() === ''}
                    onClick={saveEdit}
                  >
                    {t('templates.save')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className={css.toolbar}>
                  <input
                    type="text"
                    className={css.search}
                    placeholder={t('templates.searchPlaceholder')}
                    value={query}
                    onChange={(e) => { setQuery(e.target.value) }}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setStatusNote(null)
                      setEditing({
                        id: `tpl-${String(Date.now())}`,
                        title: '',
                        category: activeCategory !== FILTER_ALL && activeCategory !== FILTER_PINNED
                          ? activeCategory
                          : t('templates.defaultCategory'),
                        body: '',
                      })
                    }}
                  >
                    {t('templates.new')}
                  </Button>
                </div>
                <div className={css.filterRow}>
                  <div className={css.categoryPills} role="tablist" aria-label={t('templates.fieldCategory')}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeCategory === FILTER_ALL}
                      className={activeCategory === FILTER_ALL ? `${css.pill} ${css.pillActive}` : css.pill}
                      onClick={() => { setActiveCategory(FILTER_ALL) }}
                    >
                      {t('templates.filterAll')}
                    </button>
                    {pinnedCount > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeCategory === FILTER_PINNED}
                        className={activeCategory === FILTER_PINNED ? `${css.pill} ${css.pillActive}` : css.pill}
                        onClick={() => { setActiveCategory(FILTER_PINNED) }}
                      >
                        {t('templates.filterPinned')}
                      </button>
                    )}
                    {categories.map(cat => (
                      <button
                        key={cat}
                        type="button"
                        role="tab"
                        aria-selected={activeCategory === cat}
                        className={activeCategory === cat ? `${css.pill} ${css.pillActive}` : css.pill}
                        onClick={() => { setActiveCategory(cat) }}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                  <div className={css.utilityActions}>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".json,application/json"
                      className={css.hiddenFileInput}
                      onChange={handleImportFile}
                    />
                    <button
                      type="button"
                      className={css.utilityLink}
                      onClick={() => { fileInputRef.current?.click() }}
                    >
                      {t('templates.import')}
                    </button>
                    <button type="button" className={css.utilityLink} onClick={handleExport}>
                      {t('templates.export')}
                    </button>
                    <button
                      type="button"
                      className={css.utilityLink}
                      onClick={() => {
                        commitTemplates(restoreDefaultPromptTemplates(templates))
                        setStatusNote({ kind: 'info', text: t('templates.restoredDefaults') })
                      }}
                    >
                      {t('templates.restoreDefaults')}
                    </button>
                  </div>
                </div>
                {statusNote !== null && (
                  <p className={statusNote.kind === 'error' ? css.statusError : css.statusInfo} role="status">
                    {statusNote.text}
                  </p>
                )}
                <div className={css.list}>
                  {filtered.length === 0 ? (
                    <p className={css.empty}>{t('templates.empty')}</p>
                  ) : filtered.map((item) => {
                    const vars = extractTemplateVariables(item.body)
                    return (
                      <article key={item.id} className={css.item} data-template-id={item.id}>
                        <div className={css.itemHeader}>
                          <div className={css.itemHeading}>
                            <button
                              type="button"
                              className={item.pinned === true ? `${css.pinButton} ${css.pinActive}` : css.pinButton}
                              aria-label={item.pinned === true ? t('templates.unpin') : t('templates.pin')}
                              aria-pressed={item.pinned === true}
                              onClick={() => { commitTemplates(togglePromptTemplatePin(templates, item.id)) }}
                            >
                              {item.pinned === true ? '★' : '☆'}
                            </button>
                            <span className={css.itemTitle}>{item.title}</span>
                            <span className={css.category}>{item.category}</span>
                          </div>
                          <div className={css.itemActions}>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                const duplicated = duplicatePromptTemplate(
                                  templates,
                                  item.id,
                                  t('templates.copySuffix'),
                                  `tpl-${String(Date.now())}`,
                                )
                                commitTemplates(duplicated.templates)
                                if (duplicated.created !== undefined) setEditing(duplicated.created)
                              }}
                            >
                              {t('templates.duplicate')}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { setEditing(item) }}>
                              {t('templates.edit')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => { commitTemplates(deletePromptTemplate(templates, item.id)) }}
                            >
                              {t('templates.delete')}
                            </Button>
                            <Button size="sm" variant="primary" onClick={() => { pickTemplate(item) }}>
                              {t('templates.use')}
                            </Button>
                          </div>
                        </div>
                        <p className={css.preview}>{item.body}</p>
                        {vars.length > 0 && (
                          <div className={css.varStrip}>
                            {vars.map(varName => (
                              <span key={varName} className={css.varChip}>{`{{${varName}}}`}</span>
                            ))}
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}

/** Registers the prompt-templates toolbar control in `conversation.input.left`. */
export const promptTemplatesEntry = {
  name: 'conversation-prompt-templates',
  apply(ctx: Context): void {
    ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: 'prompt-templates',
      order: 35,
      locale: NS,
      inject: (sessionId: SessionId): PromptTemplatesInjected => ({
        insertText: (text: string) => {
          const actx = ctx.sessions.scope(sessionId)
          const conversation = actx?.get('conversation')
          if (actx === undefined || conversation === undefined) return
          const shell = conversation.input.for(actx)
          const current = shell.state.getSnapshot().draft
          const nextDraft = current.trim() === '' ? text : `${current}\n\n${text}`
          shell.setDraft(nextDraft)
          shell.focus()
        },
      }),
    }, PromptTemplatesButton)), 'ui-conversation: prompt-templates')
  },
}
