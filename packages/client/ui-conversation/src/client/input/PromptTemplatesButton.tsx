/**
 * Composer left-toolbar Prompt Templates picker and editor modal registered into
 * `conversation.input.left`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { useMemo, useState } from 'react'
import { Button, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from '../locales.ts'
import {
  deletePromptTemplate,
  extractTemplateVariables,
  loadPromptTemplates,
  renderTemplateBody,
  savePromptTemplates,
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

/**
 * Compact composer button opening the prompt template picker, variable fill-in, and editor modal.
 * @param props - session composer insert handle and localized copy helper.
 * @returns the toolbar button plus modal when open.
 */
export function PromptTemplatesButton({ insertText, t }: PromptTemplatesButtonProps) {
  const [open, setOpen] = useState(false)
  const [templates, setTemplates] = useState<PromptTemplate[]>(() => loadPromptTemplates())
  const [query, setQuery] = useState('')
  const [filling, setFilling] = useState<PromptTemplate | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<PromptTemplate | null>(null)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return templates
    return templates.filter(item =>
      item.title.toLowerCase().includes(q)
      || item.category.toLowerCase().includes(q)
      || item.body.toLowerCase().includes(q),
    )
  }, [query, templates])

  const commitTemplates = (next: PromptTemplate[]): void => {
    setTemplates(next)
    savePromptTemplates(next)
  }

  const pickTemplate = (template: PromptTemplate): void => {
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

  const saveEdit = (): void => {
    if (editing === null || editing.title.trim() === '' || editing.body.trim() === '') return
    const next = upsertPromptTemplate(templates, {
      id: editing.id,
      title: editing.title.trim(),
      category: editing.category.trim() || t('templates.defaultCategory'),
      body: editing.body,
    })
    commitTemplates(next)
    setEditing(null)
  }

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
            setOpen(true)
          }}
        >
          <span>{t('templates.button')}</span>
        </button>
      </Tooltip>
      {open && (
        <Modal
          open={open}
          closeLabel={t('templates.cancel')}
          onClose={() => {
            setFilling(null)
            setEditing(null)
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
              <div className={css.form}>
                {extractTemplateVariables(filling.body).map(varName => (
                  <label key={varName} className={css.field}>
                    <span className={css.label}>{varName}</span>
                    <input
                      type="text"
                      className={css.search}
                      value={values[varName] ?? ''}
                      onChange={(e) => {
                        const val = e.target.value
                        setValues(prev => ({ ...prev, [varName]: val }))
                      }}
                    />
                  </label>
                ))}
                <div className={css.actions}>
                  <Button size="sm" variant="ghost" onClick={() => { setFilling(null) }}>
                    {t('templates.back')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={submitFilled}>
                    {t('templates.insert')}
                  </Button>
                </div>
              </div>
            ) : editing !== null ? (
              <div className={css.form}>
                <label className={css.field}>
                  <span className={css.label}>{t('templates.fieldTitle')}</span>
                  <input
                    type="text"
                    className={css.search}
                    value={editing.title}
                    onChange={(e) => { setEditing({ ...editing, title: e.target.value }) }}
                  />
                </label>
                <label className={css.field}>
                  <span className={css.label}>{t('templates.fieldCategory')}</span>
                  <input
                    type="text"
                    className={css.search}
                    value={editing.category}
                    onChange={(e) => { setEditing({ ...editing, category: e.target.value }) }}
                  />
                </label>
                <label className={css.field}>
                  <span className={css.label}>{t('templates.fieldBody')}</span>
                  <textarea
                    className={css.textarea}
                    value={editing.body}
                    onChange={(e) => { setEditing({ ...editing, body: e.target.value }) }}
                  />
                </label>
                <div className={css.actions}>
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
                    variant="outline"
                    onClick={() => {
                      setEditing({
                        id: `tpl-${String(Date.now())}`,
                        title: '',
                        category: t('templates.defaultCategory'),
                        body: '',
                      })
                    }}
                  >
                    {t('templates.new')}
                  </Button>
                </div>
                <div className={css.list}>
                  {filtered.map(item => (
                    <div key={item.id} className={css.item}>
                      <div className={css.itemHeader}>
                        <span className={css.itemTitle}>{item.title}</span>
                        <span className={css.category}>{item.category}</span>
                      </div>
                      <p className={css.preview}>{item.body}</p>
                      <div className={css.actions}>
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
                  ))}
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
  inject: ['slots', 'conversation', 'sessions'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: 'prompt-templates',
      order: 30,
      locale: NS,
      inject: (sessionId: SessionId): PromptTemplatesInjected => {
        const actx = ctx.sessions.scope(sessionId)
        if (actx === undefined) throw new Error(`prompt templates: session "${sessionId}" resolved no scope`)
        const conversation = actx.get('conversation')
        if (conversation === undefined) throw new Error('prompt templates: conversation service unavailable')
        return {
          insertText: (text: string) => {
            const shell = conversation.input.for(actx)
            const current = shell.state.getSnapshot().draft
            const next = current.trim() === '' ? text : `${current}\n\n${text}`
            shell.setDraft(next)
          },
        }
      },
    }, PromptTemplatesButton))
  },
}
