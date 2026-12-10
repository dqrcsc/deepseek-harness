/**
 * Interactive Mermaid diagram card for Markdown previews with zoom controls,
 * source/diagram toggle, and SVG/PNG one-click export.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Button, FenceCodeBlock, type MarkdownCodeLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './MarkdownBody.module.css'

/** Props for {@link MermaidFence}. */
export interface MermaidFenceProps extends PropsLocale<'documentMarkdown'> {
  readonly code: string
  readonly streaming: boolean
  readonly codeLabels: MarkdownCodeLabels
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 2.5
const ZOOM_STEP = 0.25

/**
 * Render a `mermaid` fenced block as an interactive diagram with zoom and SVG/PNG export,
 * falling back cleanly to highlighted source while streaming or on invalid syntax.
 * @param props - diagram source, streaming status, code labels, and locale copy.
 * @returns interactive diagram card or source fallback.
 */
export function MermaidFence({ code, streaming, codeLabels, t }: MermaidFenceProps): ReactNode {
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    if (streaming || code.trim() === '') return
    let cancelled = false
    setFailed(false)
    const dark = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
    void import('./mermaid-runtime.ts')
      .then(runtime => runtime.renderMermaidSvg(code, dark))
      .then((rendered) => {
        if (!cancelled) setSvg(rendered)
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(null)
          setFailed(true)
        }
      })
    return () => { cancelled = true }
  }, [code, streaming])

  if (streaming || failed || svg === null) {
    return <FenceCodeBlock lang="mermaid" code={code} streaming={streaming} labels={codeLabels} diff={false} />
  }

  const exportSvg = (): void => {
    void import('./mermaid-runtime.ts').then((runtime) => { runtime.downloadMermaidSvg(svg) })
  }

  const exportPng = (): void => {
    void import('./mermaid-runtime.ts').then(runtime => runtime.downloadMermaidPng(svg))
      .catch(() => { /* Canvas PNG export can be refused in restricted browsers. */ })
  }

  return (
    <div className={css.mermaidCard} data-mermaid-diagram="">
      <div className={css.mermaidToolbar}>
        <span className={css.mermaidTitle}>{t('mermaid.title')}</span>
        <div className={css.mermaidControls}>
          {!showSource && (
            <>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('mermaid.zoomOut')}
                disabled={zoom <= MIN_ZOOM}
                onClick={() => { setZoom(z => Math.max(MIN_ZOOM, Number((z - ZOOM_STEP).toFixed(2)))) }}
              >
                -
              </Button>
              <span className={css.mermaidZoomLabel}>{`${String(Math.round(zoom * 100))}%`}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('mermaid.zoomIn')}
                disabled={zoom >= MAX_ZOOM}
                onClick={() => { setZoom(z => Math.min(MAX_ZOOM, Number((z + ZOOM_STEP).toFixed(2)))) }}
              >
                +
              </Button>
              {zoom !== 1 && (
                <Button size="sm" variant="ghost" onClick={() => { setZoom(1) }}>
                  {t('mermaid.zoomReset')}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={exportSvg}>{t('mermaid.exportSvg')}</Button>
              <Button size="sm" variant="outline" onClick={exportPng}>{t('mermaid.exportPng')}</Button>
            </>
          )}
          <Button size="sm" variant="ghost" onClick={() => { setShowSource(v => !v) }}>
            {showSource ? t('mermaid.viewDiagram') : t('mermaid.viewSource')}
          </Button>
        </div>
      </div>
      {showSource ? (
        <FenceCodeBlock lang="mermaid" code={code} streaming={false} labels={codeLabels} diff={false} />
      ) : (
        <div className={css.mermaidCanvas}>
          <div
            className={css.mermaidSvgWrap}
            style={{ transform: `scale(${String(zoom)})`, transformOrigin: 'top left' }}
            // Rendered with Mermaid `securityLevel: 'strict'` and sanitized via DOMPurify in mermaid-runtime.ts.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      )}
    </div>
  )
}
