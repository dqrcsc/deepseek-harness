/** Static or interactive HTML in an opaque iframe, with viewport presets and new-tab presentation. */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { LoadingIndicator } from '../LoadingIndicator.tsx'
import { hostFileOf } from '../rpc.ts'
import { RegionOverlay, type RegionOverlayLabels } from '../annotations/RegionOverlay.tsx'
import { createHtmlDocument } from './bootstrap.ts'
import { createBasicHtmlDocument } from './basic-document.ts'
import { packHtml } from './pack.ts'
import { createReadHtmlRelative } from './read-relative.ts'
import type { ReadHtmlRelated } from './read-relative.ts'
import type {} from './locales.ts'
import css from './HtmlBody.module.css'

/** Responsive preview viewport preset for HTML reports and slide decks. */
export type HtmlViewportPreset = 'desktop' | 'tablet' | 'mobile'

/** Standard document inputs plus this renderer's dictionary. */
export type HtmlBodyProps = DocumentPreviewProps & PropsLocale<'documentHtml'> & InjectFace<HtmlBodyInjected>

/** Related-file reader and accepted preview mode supplied by the plugin. */
export interface HtmlBodyInjected {
  hooks: { interactivePreview: ObservableSnapshot<boolean> }
  /** Ordinary Remote callback bound by this renderer's Slot inject. */
  readonly readRelated: ReadHtmlRelated
}

type FrameInput = Pick<HtmlBodyProps, 'resourceAddress' | 'readRelated' | 'addResource' | 'setResources'> & {
  readonly data: Uint8Array<ArrayBuffer>
  readonly signal: AbortSignal
  readonly frameName: string
  readonly viewport: HtmlViewportPreset
  readonly onReadyUrl: (url: string | undefined) => void
}

type FrameState = Pick<FrameInput, 'data' | 'readRelated'> & { readonly url: string | undefined }

/** One mounted file owns its root Blob; replacing content also replaces the browsing context. */
function HtmlFrame({
  data, resourceAddress, readRelated, addResource, setResources, signal, frameName, viewport, onReadyUrl, t,
}: FrameInput & { t: HtmlBodyProps['t'] }): ReactNode {
  const [frame, setFrame] = useState<FrameState>()
  useEffect(() => {
    const controller = new AbortController()
    const resources = new Set<string>()
    const readRelative = createReadHtmlRelative(readRelated, resourceAddress, signal, (address) => {
      resources.add(address)
      addResource(address)
    })
    let url: string | undefined
    void (async () => {
      try {
        const bundle = await packHtml(data, readRelative, controller.signal)
        controller.signal.throwIfAborted()
        const html = createHtmlDocument(bundle)
        url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
        setFrame({ data, readRelated, url })
        onReadyUrl(url)
      } catch {
        if (!controller.signal.aborted) {
          setFrame({ data, readRelated, url: undefined })
          onReadyUrl(undefined)
        }
      } finally {
        if (!controller.signal.aborted && !signal.aborted) setResources([...resources])
      }
    })()
    return () => {
      controller.abort()
      onReadyUrl(undefined)
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [data, readRelated, resourceAddress, addResource, setResources, signal, onReadyUrl])

  if (frame?.data !== data || frame.readRelated !== readRelated) {
    return <LoadingIndicator label={t('loading')} />
  }
  if (frame.url === undefined) return <p className={css.status} role="alert">{t('failed')}</p>
  return (
    <iframe
      key={frame.url}
      name={frameName}
      className={clsx(css.frame, viewport === 'tablet' && css.frameTablet, viewport === 'mobile' && css.frameMobile)}
      data-html-viewport={viewport}
      src={frame.url}
      sandbox="allow-scripts"
      title={t('frame')}
      data-html-preview
    />
  )
}

/**
 * Render complete HTML with responsive viewport toggles and full-screen new-tab launch.
 * @param props - document bytes, hooks, related-file reader and locale.
 * @returns an isolated HTML document, or nothing for text delivery.
 */
export function HtmlBody({
  content, resourceAddress, readRelated, useTabInfo, useInteractivePreview, addResource, setResources, t,
}: HtmlBodyProps): ReactNode {
  const interactivePreview = useInteractivePreview(value => value)
  const { tab } = useTabInfo()
  const [viewport, setViewport] = useState<HtmlViewportPreset>('desktop')
  const [boxMode, setBoxMode] = useState(false)
  const [interactiveUrl, setInteractiveUrl] = useState<string | undefined>(undefined)
  const hostFile = useMemo(() => hostFileOf(resourceAddress), [resourceAddress])
  const targetLabel = useMemo(() => pathPartsOf(hostFile.path).name, [hostFile.path])
  const regionLabels = useMemo<RegionOverlayLabels>(() => ({
    placeholder: t('boxPlaceholder'),
    save: t('boxSave'),
    cancel: t('boxCancel'),
  }), [t])
  useEffect(() => {
    if (!interactivePreview) setResources([])
  }, [interactivePreview, setResources])
  if (content.kind !== 'bytes') return null
  const frameName = `dsh-sidebar-html-${tab.id}`

  const openInNewTab = (): void => {
    if (interactivePreview && interactiveUrl !== undefined) {
      window.open(interactiveUrl, '_blank', 'noopener,noreferrer')
      return
    }
    const blob = new Blob([content.data], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    setTimeout(() => { URL.revokeObjectURL(url) }, 60_000)
  }

  return (
    <div className={css.shell} data-html-shell="">
      <div className={css.toolbar} data-html-toolbar="">
        <div className={css.viewportGroup} role="group" aria-label={t('viewport.label')}>
          {(['desktop', 'tablet', 'mobile'] as const).map(preset => (
            <Button
              key={preset}
              size="sm"
              variant={viewport === preset ? 'primary' : 'ghost'}
              aria-pressed={viewport === preset}
              onClick={() => { setViewport(preset) }}
            >
              {t(`viewport.${preset}`)}
            </Button>
          ))}
        </div>
        <div className={css.toolbarActions}>
          <Button
            size="sm"
            variant={boxMode ? 'primary' : 'ghost'}
            aria-pressed={boxMode}
            data-html-box-toggle=""
            onClick={() => { setBoxMode(v => !v) }}
          >
            {t('boxAnnotate')}
          </Button>
          <Button size="sm" variant="outline" onClick={openInNewTab}>
            {t('openNewTab')}
          </Button>
        </div>
      </div>
      <div className={css.stage}>
        {interactivePreview
          ? (
            <HtmlFrame
              key={resourceAddress}
              data={content.data}
              resourceAddress={resourceAddress}
              readRelated={readRelated}
              signal={tab.signal}
              frameName={frameName}
              viewport={viewport}
              onReadyUrl={setInteractiveUrl}
              addResource={addResource}
              setResources={setResources}
              t={t}
            />
          )
          : <BasicHtmlFrame data={content.data} frameName={frameName} viewport={viewport} t={t} />}
        <RegionOverlay
          sessionId={hostFile.sessionId}
          targetPath={hostFile.path}
          targetLabel={targetLabel}
          targetKind="html"
          resourceAddress={resourceAddress}
          viewport={viewport}
          active={boxMode}
          labels={regionLabels}
        />
      </div>
    </div>
  )
}

/** Static preview mounts a separate browsing context so a mode change retires running scripts. */
function BasicHtmlFrame({
  data, frameName, viewport, t,
}: Pick<FrameInput, 'data' | 'frameName' | 'viewport'> & { t: HtmlBodyProps['t'] }): ReactNode {
  const html = useMemo(() => {
    try {
      return createBasicHtmlDocument(data)
    } catch {
      // Malformed UTF-8 files cannot produce a document.
      return undefined
    }
  }, [data])
  if (html === undefined) return <p className={css.status} role="alert">{t('failed')}</p>
  return (
    <iframe
      name={frameName}
      className={clsx(css.frame, viewport === 'tablet' && css.frameTablet, viewport === 'mobile' && css.frameMobile)}
      data-html-viewport={viewport}
      srcDoc={html}
      sandbox=""
      title={t('frame')}
      data-html-preview
    />
  )
}
