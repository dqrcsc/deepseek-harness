// @vitest-environment jsdom
/** WP3.3 pasted screenshot annotation: opens VisualAnnotatorModal from thumbnail/lightbox and replaces draft attachment. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import type { ComposerImageAttachment, DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ComposerAttachments } from '../src/client/ComposerAttachments.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('WP3.3 ComposerAttachments screenshot annotation', () => {
  it('opens VisualAnnotatorModal from thumbnail and atomically replaces the draft image attachment', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
    } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })

    const id = 'att-1' as DraftAttachmentId
    const imageAttachment: ComposerImageAttachment = {
      kind: 'image',
      id,
      file: new File([new Uint8Array([1, 2, 3])], 'screen.png', { type: 'image/png' }),
      previewUrl: 'blob:screen-1',
      width: 400,
      height: 300,
    }
    const onReplaceAttachment = vi.fn()
    const onRemoveAttachment = vi.fn()
    const onAddFiles = vi.fn()

    render(
      <ComposerAttachments
        attachments={[imageAttachment]}
        canAcceptDrop={true}
        onAddFiles={onAddFiles}
        onRemoveAttachment={onRemoveAttachment}
        onReplaceAttachment={onReplaceAttachment}
        uploads={{}}
        onRetryFile={vi.fn()}
        uploadFailureText={() => ''}
        t={makeTranslate(en)}
        readFileDrag={() => undefined}
        useDocumentPortal={() => ({ children }) => <>{children}</>}
      />,
    )

    fireEvent.click(document.body.querySelector(`[data-attachment-annotate="${id}"]`)!)
    const stage = document.body.querySelector('[data-visual-annotator-stage]') as HTMLElement
    stage.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    })
    const svg = document.body.querySelector('[data-visual-annotator-svg]')!
    fireEvent.pointerDown(svg, { button: 0, clientX: 10, clientY: 10 })
    fireEvent.pointerMove(svg, { clientX: 100, clientY: 80 })
    fireEvent.pointerUp(svg, { clientX: 100, clientY: 80 })

    fireEvent.click(screen.getByRole('button', { name: en['image.annotateApply'] }))
    await vi.waitFor(() => { expect(onReplaceAttachment).toHaveBeenCalledOnce() })
    expect(onReplaceAttachment.mock.calls[0]![0]).toBe(id)
    const replaced = onReplaceAttachment.mock.calls[0]![1] as File
    expect(replaced.name).toBe('screen-annotated.png')
    expect(replaced.type).toBe('image/png')
    expect(onRemoveAttachment).not.toHaveBeenCalled()
  })

  it('hides thumbnail annotate trigger while image upload is in progress', () => {
    const id = 'att-uploading' as DraftAttachmentId
    const imageAttachment: ComposerImageAttachment = {
      kind: 'image',
      id,
      file: new File([new Uint8Array([1, 2, 3])], 'busy.png', { type: 'image/png' }),
      previewUrl: 'blob:screen-busy',
    }
    render(
      <ComposerAttachments
        attachments={[imageAttachment]}
        canAcceptDrop={true}
        onAddFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onReplaceAttachment={vi.fn()}
        uploads={{ [id]: { status: 'uploading', loaded: 1, total: 3 } }}
        onRetryFile={vi.fn()}
        uploadFailureText={() => ''}
        t={makeTranslate(en)}
        readFileDrag={() => undefined}
        useDocumentPortal={() => ({ children }) => <>{children}</>}
      />,
    )
    expect(document.body.querySelector(`[data-attachment-annotate="${id}"]`)).toBeNull()
  })
})
