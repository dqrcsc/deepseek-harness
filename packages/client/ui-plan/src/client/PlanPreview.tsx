/** Read-only Markdown viewer for logged plans and temporary review documents. */
import { useCallback, useMemo, useRef } from 'react'
import { FileTypeIcon, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from './plan-resource.ts'
import { isReviewPreviewAddress } from './review-preview.ts'
import { planFailureLine } from './failure-line.ts'
import css from './PlanPreview.module.css'

type PlanPreviewProps = PropsRuntime<'sidebar.right.pane.tab'> & Partial<PropsRenderFactories> & PropsLocale<'plan'>

/**
 * Render the submitted plan with its complete Markdown.
 * @param props - Framework-bound tab identity, resource, and copy.
 * @returns the plan document or a localized loading/failure state.
 */
export function PlanPreview({ useTabInfo, useResource, renderFactorySlot, t }: PlanPreviewProps) {
  const tab = useTabInfo()
  const documentRef = useRef<HTMLDivElement | null>(null)
  const getSelectionText = useCallback((): string => {
    const selection = typeof window === 'undefined' ? null : window.getSelection()
    if (selection === null || selection.isCollapsed) return ''
    const host = documentRef.current
    if (host !== null && selection.anchorNode !== null && !host.contains(selection.anchorNode)) return ''
    return selection.toString().trim()
  }, [])
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const temporary = isReviewPreviewAddress(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = temporary ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  const labels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied'), toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') } },
    footnotes: t('markdown.footnotes'),
  }), [t])
  if (plan === undefined) return (
    <div className={css.message} role="status">
      {temporary ? t('preview.expired') : resource.status === 'none' ? t('preview.unavailable')
        : resource.status === 'failed' ? t('preview.failed') : t('preview.loading')}
      {!temporary && resource.failure !== undefined && <p>{planFailureLine(t, resource.failure)}</p>}
    </div>
  )
  const targetPath = 'callId' in plan && typeof plan.callId === 'string'
    ? plan.callId
    : tab.tab.navigation.address
  return (
    <section className={css.preview} data-plan-preview={targetPath} aria-label={plan.title}>
      <div ref={documentRef} className={css.document}><MarkdownText text={plan.markdown} labels={labels} /></div>
      {renderFactorySlot?.('sidebar.preview.annotationBar', {
        targetPath,
        targetLabel: plan.title,
        targetKind: 'plan',
        resourceAddress: tab.tab.navigation.address,
        containerRef: documentRef,
        getSelectionText,
      })}
    </section>
  )
}

/**
 * Display a plain file icon and the heading in its tab after resource recovery.
 * @param props - Framework-bound tab identity and resource reader.
 * @returns a decorative file icon followed by the recovered title or initial localized label.
 */
export function PlanTitle({ useTabInfo, useResource }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  const tab = useTabInfo()
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = isReviewPreviewAddress(tab.tab.navigation.address)
    ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  return <><FileTypeIcon kind="other" size={16} className={css.titleIcon} />{plan?.title ?? tab.tab.title}</>
}
