/** Lightweight modal editor for annotating pasted screenshots with red boxes, arrows, and mosaic redaction. */
import { useRef, useState, type ReactNode } from 'react'
import { Button } from '../Button.tsx'
import { Modal } from '../Modal.tsx'
import { renderMarksToCanvas, type VisualAnnotatorTool, type VisualMark } from './geometry.ts'
import { VisualAnnotatorCanvas } from './VisualAnnotatorCanvas.tsx'
import css from './VisualAnnotator.module.css'

/** Caller-supplied localized copy for {@link VisualAnnotatorModal}. */
export interface VisualAnnotatorLabels {
  readonly title: string
  readonly toolRect: string
  readonly toolArrow: string
  readonly toolMosaic: string
  readonly undo: string
  readonly reset: string
  readonly cancel: string
  readonly apply: string
  readonly hint: string
}

/** Inputs for {@link VisualAnnotatorModal}. */
export interface VisualAnnotatorModalProps {
  /** Whether the editor modal is visible. */
  readonly open: boolean
  /** Image preview URL to annotate. */
  readonly src: string
  /** Original filename used to derive the `-annotated.png` filename. */
  readonly filename: string
  /** Localized labels owned by the calling plugin. */
  readonly labels: VisualAnnotatorLabels
  /** Close without applying changes. */
  readonly onClose: () => void
  /** Receives the newly rendered annotated PNG `File` on apply. */
  readonly onApply: (annotatedFile: File) => void
}

function annotatedFilename(original: string): string {
  const trimmed = original.trim() || 'screenshot'
  const dot = trimmed.lastIndexOf('.')
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed
  return base.endsWith('-annotated') ? `${base}.png` : `${base}-annotated.png`
}

/**
 * Modal editor enabling users to draw red boxes, arrows, and real pixel-block mosaic redaction on a screenshot.
 * @param props - Modal open state, source image, localized labels, and apply callback.
 * @returns Modal element when open, otherwise null.
 */
export function VisualAnnotatorModal({
  open,
  src,
  filename,
  labels,
  onClose,
  onApply,
}: VisualAnnotatorModalProps): ReactNode {
  const imageRef = useRef<HTMLImageElement | null>(null)
  const [tool, setTool] = useState<VisualAnnotatorTool>('rect')
  const [marks, setMarks] = useState<readonly VisualMark[]>([])
  const [exporting, setExporting] = useState(false)

  if (!open) return null

  const handleApply = async (): Promise<void> => {
    const img = imageRef.current
    if (img === null || exporting) return
    setExporting(true)
    try {
      const { blob } = await renderMarksToCanvas(img, marks)
      const file = new File([blob], annotatedFilename(filename), { type: 'image/png' })
      onApply(file)
      setMarks([])
      onClose()
    } finally {
      setExporting(false)
    }
  }

  return (
    <Modal open={open} title={labels.title} closeLabel={labels.cancel} onClose={onClose}>
      <div className={css.modalBody} data-visual-annotator-modal="">
        <div className={css.toolbar}>
          <div className={css.toolGroup} role="group" aria-label={labels.title}>
            <Button
              size="sm"
              variant={tool === 'rect' ? 'primary' : 'outline'}
              aria-pressed={tool === 'rect'}
              onClick={() => { setTool('rect') }}
            >
              {labels.toolRect}
            </Button>
            <Button
              size="sm"
              variant={tool === 'arrow' ? 'primary' : 'outline'}
              aria-pressed={tool === 'arrow'}
              onClick={() => { setTool('arrow') }}
            >
              {labels.toolArrow}
            </Button>
            <Button
              size="sm"
              variant={tool === 'mosaic' ? 'primary' : 'outline'}
              aria-pressed={tool === 'mosaic'}
              onClick={() => { setTool('mosaic') }}
            >
              {labels.toolMosaic}
            </Button>
          </div>
          <div className={css.toolGroup}>
            <Button
              size="sm"
              variant="ghost"
              disabled={marks.length === 0}
              onClick={() => { setMarks(prev => prev.slice(0, -1)) }}
            >
              {labels.undo}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={marks.length === 0}
              onClick={() => { setMarks([]) }}
            >
              {labels.reset}
            </Button>
          </div>
        </div>

        <div className={css.stageFrame}>
          <VisualAnnotatorCanvas
            src={src}
            alt={filename}
            tool={tool}
            marks={marks}
            imageRef={imageRef}
            onChange={setMarks}
          />
        </div>

        <div className={css.footer}>
          <span className={css.hint}>{labels.hint}</span>
          <div className={css.toolGroup}>
            <Button size="sm" variant="ghost" onClick={onClose}>
              {labels.cancel}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={marks.length === 0 || exporting}
              onClick={() => { void handleApply() }}
            >
              {labels.apply}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
