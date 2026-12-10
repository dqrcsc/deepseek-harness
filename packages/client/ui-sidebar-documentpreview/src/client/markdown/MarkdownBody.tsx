/** One retained Markdown renderer with document TOC outline and Mermaid diagram zoom/export. */
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Button,
  FenceCodeBlock,
  MarkdownDelegateProvider,
  MarkdownText,
  type MarkdownDelegateFenceInfo,
  type MarkdownLabels,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { splitFrontmatter } from './frontmatter.ts'
import type { FrontmatterFieldsProps } from './frontmatter-fields.tsx'
import { MermaidFence } from './MermaidFence.tsx'
import { extractMarkdownHeadings } from './outline.ts'
import { markdownImageUrl } from './path-images.ts'
import type {} from './locales.ts'
import css from './MarkdownBody.module.css'

/** Show the verbatim frontmatter when the field-list chunk cannot load. */
function FrontmatterFallback({ fallback }: FrontmatterFieldsProps): ReactNode {
  return fallback
}

const FrontmatterFields = lazy(() => import('./frontmatter-fields.tsx').then(
  module => ({ default: module.FrontmatterFields }),
  // The failed chunk only removes the field layout; the body and verbatim metadata stay usable.
  () => ({ default: FrontmatterFallback }),
))

/** Standard document inputs and this implementation's locale. */
export type MarkdownBodyProps = DocumentPreviewProps & PropsLocale<'documentMarkdown'>

/**
 * Render one accumulated document; EOF completes the primitive's full parse.
 * Adds collapsible heading TOC navigation when >= 2 headings exist, and upgrades
 * `mermaid` fences with interactive zoom and SVG/PNG export.
 * @param props - owner-loaded contents and localized primitive labels.
 * @returns Markdown content, or nothing for a non-text delivery.
 */
export function MarkdownBody({ content, resourceAddress, useResource, t }: MarkdownBodyProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [tocOpen, setTocOpen] = useState(false)
  const absolutePath = useResource<'file'>(resourceAddress).value?.absolutePath
  const pathImages = useMemo<MarkdownPathImages>(() => ({
    resolve: value => markdownImageUrl(document.baseURI, absolutePath, value),
  }), [absolutePath])
  const copyLabel = t('code.copy')
  const copiedLabel = t('code.copied')
  const footnotes = t('footnotes')
  const codeLabel = t('codeBlock.title')
  const wrapLabel = t('codeBlock.wrap')
  const unwrapLabel = t('codeBlock.unwrap')
  const labels = useMemo<MarkdownLabels>(() => ({
    code: { copyLabel, copiedLabel, toolbarLabels: { codeLabel, wrapLabel, unwrapLabel } }, footnotes,
  }), [copyLabel, copiedLabel, footnotes, codeLabel, wrapLabel, unwrapLabel])
  const text = content.kind === 'text' ? content.text : ''
  const split = useMemo(() => splitFrontmatter(text), [text])
  const markdownBody = split?.body ?? text
  const headings = useMemo(() => extractMarkdownHeadings(markdownBody), [markdownBody])

  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo): ReactNode => {
    if (fence.lang === 'mermaid') {
      return <MermaidFence code={fence.code} streaming={fence.streaming} codeLabels={labels.code} t={t} />
    }
    return <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={labels.code} diff={false} />
  }, [labels.code, t])

  const scrollToHeading = useCallback((headingIndex: number): void => {
    const root = containerRef.current
    if (root === null) return
    const nodes = root.querySelectorAll('h1, h2, h3, h4')
    const target = nodes[headingIndex]
    if (target !== undefined) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [])

  if (content.kind !== 'text') return null
  return (
    <div ref={containerRef} className={css.document} data-document-markdown>
      {headings.length >= 2 && (
        <div className={css.tocBar} data-markdown-toc="">
          <Button size="sm" variant={tocOpen ? 'primary' : 'outline'} onClick={() => { setTocOpen(open => !open) }}>
            {t('toc.button', { count: String(headings.length) })}
          </Button>
          {tocOpen && (
            <nav className={css.tocPanel} aria-label={t('toc.title')}>
              <ul className={css.tocList}>
                {headings.map(heading => (
                  <li key={`${String(heading.index)}:${heading.text}`} style={{ paddingLeft: `${String((heading.level - 1) * 12)}px` }}>
                    <button
                      type="button"
                      className={css.tocItem}
                      onClick={() => {
                        scrollToHeading(heading.index)
                        setTocOpen(false)
                      }}
                    >
                      {heading.text}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
      )}
      {split === undefined ? null : <FrontmatterBox source={split.source} />}
      <MarkdownDelegateProvider renderCode={renderCode}>
        <MarkdownText text={markdownBody} streaming={!content.eof} labels={labels} pathImages={pathImages} />
      </MarkdownDelegateProvider>
    </div>
  )
}

/**
 * Frame one frontmatter block and choose its field list or verbatim source.
 * @param props - YAML between the frontmatter delimiters.
 * @returns the metadata box; it collapses when the document has no content.
 */
function FrontmatterBox({ source }: { source: string }): ReactNode {
  const verbatim = <pre className={css.frontmatterSource}>{source}</pre>
  return (
    <div className={css.frontmatter} data-document-frontmatter>
      <Suspense fallback={verbatim}><FrontmatterFields source={source} fallback={verbatim} /></Suspense>
    </div>
  )
}
