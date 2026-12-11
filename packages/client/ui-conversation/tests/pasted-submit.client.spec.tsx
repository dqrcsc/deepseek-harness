// @vitest-environment jsdom
import './control-row-dom.ts'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, conversationSnapshot as conversationFixture,
  makeTranslate, responsiveHooks, sessionSnapshot as sessionFixture, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { PASTE_COMMAND } from 'lexical'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type {
  CommandClaim, DraftAttachmentId, InputTriggerController, SubmitOutcome,
} from '../src/client/contract/input.ts'
import type { MessageSubmissionState } from '../src/client/contract/composer-submission.ts'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { shouldCollapsePastedText } from '../src/client/input/pasted-snippets.ts'
import { zh } from '../src/client/locales.ts'
import { InputBar, type InputBarProps } from '../src/client/skeleton/InputBar.tsx'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
const ZERO_RECT = (): DOMRect => ({ top: 0, bottom: 0 }) as DOMRect
Range.prototype.getBoundingClientRect = ZERO_RECT

afterEach(cleanup)

const SCTX = {} as Context
const SID = brandString<SessionId>('s1')

const LONG_PASTE = Array.from({ length: 14 }, (_, i) => `第 ${String(i + 1)} 行补充资料内容`).join('\n')

function createClipboardPasteEvent(text: string): ClipboardEvent {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files: [],
      items: [],
      getData: (format: string) => (format === 'text/plain' ? text : ''),
    },
  })
  return event
}

function mountBar(options: {
  running?: boolean
  busyEnter?: 'queue' | 'steer'
  queue?: InboxState['next-turn']
  defaultSink?: (
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: 'queue' | 'steer',
    signal: AbortSignal,
    accept: () => void,
  ) => Promise<SubmitOutcome>
  inputTriggers?: InputTriggerController
  recordHistory?: (text: string) => void
  submissionState?: () => MessageSubmissionState
} = {}) {
  const sink = vi.fn(options.defaultSink ?? (() => Promise.resolve({ kind: 'success' as const })))
  const session = createSnapshotStore<SessionSnapshot>({
    ...sessionFixture(SID),
    running: options.running ?? false,
  })
  const shell = new SessionInputShell({
    actx: SCTX,
    defaultSink: sink,
    ...(options.inputTriggers === undefined ? {} : { inputTriggers: () => options.inputTriggers }),
    ...(options.submissionState === undefined ? {} : { submissionState: options.submissionState }),
    ...(options.recordHistory === undefined
      ? {}
      : { promptHistory: { entries: () => [], record: options.recordHistory } }),
    commandAttachments: {
      serialize: () => Promise.resolve([]),
      release: () => {},
      unsupportedNotice: token => `${token.trim()} unsupported`,
    },
    inbox: createSnapshotStore<InboxState>({
      'next-turn': options.queue ?? [],
      'next-step': [],
    }),
  })
  onTestFinished(() => { shell.dispose() })

  const busyEnter = createSnapshotStore<'queue' | 'steer'>(options.busyEnter ?? 'queue')
  const renderSlot = (() => null) as InputBarProps['renderSlot']
  const props: InputBarProps = {
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId: SID,
    SessionProvider: ({ children }) => children,
    useSession: bindSnapshotSelector(session),
    useConversation: bindSnapshotSelector(createSnapshotStore(conversationFixture())),
    useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    useSessionRetainInfo: () => undefined,
    useResource,
    useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({
      ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
    })),
    useWorkspaces: bindSnapshotSelector(createSnapshotStore({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], trashedSessionIds: [],
      state: 'idle', phase: 'ready', error: null,
    })),
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks({ mobile: false }),
    ...themeHooks(),
    useAccess: () => true,
    useProjection: ((key: string, selector: (value: unknown) => unknown = value => value) =>
      selector(key === 'inbox' ? { 'next-turn': options.queue ?? [], 'next-step': [] } : undefined)),
    useInput: bindSnapshotSelector(shell.state),
    inputActions: shell.actions,
    keyboard: shell,
    addFiles: () => null,
    useFileUploads: bindSnapshotSelector(createSnapshotStore({})),
    retryFileUpload: undefined,
    registerFileIntake: createComposerFileIntake(),
    removeAttachment: () => {},
    resolveDraftAttachments: () => [],
    toggleCommandMenu: vi.fn(),
    useBusyEnter: bindSnapshotSelector(busyEnter),
    retry: vi.fn(),
    useStopShortcut: bindSnapshotSelector(createSnapshotStore<readonly string[]>(['Esc', 'Esc'])),
    useNotices: bindSnapshotSelector(shell.notices),
    useLexicon: bindSnapshotSelector(shell.lexicon),
    useMenuLauncher: bindSnapshotSelector(createSnapshotStore<string | null>(null)),
    stop: vi.fn(),
    t: makeTranslate(zh, commonZh),
    renderSlot,
    renderSlotChain: (_key, _owner, fallback) => fallback?.fallback,
    variant: 'composer',
    occurrence: 'main',
  }

  const view = render(<InputBar {...props} />)
  const textbox = view.getByRole('textbox')
  return { view, textbox, shell, sink }
}

describe('collapsed long-paste submission', () => {
  it('delivers collapsed pasted text alongside typed text on Enter steering and clears only after accept', async () => {
    const recorded: string[] = []
    const submissionState = vi.fn<() => MessageSubmissionState>(() => ({
      runMode: 'default',
      running: true,
      newSession: false,
    }))
    const { view, textbox, shell, sink } = mountBar({
      running: true,
      busyEnter: 'steer',
      recordHistory: (text) => { recorded.push(text) },
      submissionState,
    })

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
    })
    expect(view.container.querySelector('[data-pasted-snippets]')).not.toBeNull()
    expect(shell.pastedSnippets.getSnapshot()).toHaveLength(1)

    act(() => { shell.setDraft('这是补充信息') })
    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
      await Promise.resolve()
    })

    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]?.[0]).toBe(`${LONG_PASTE}\n\n这是补充信息`)
    expect(sink.mock.calls[0]?.[2]).toBe('steer')
    expect(submissionState).toHaveBeenCalledTimes(1)
    expect(recorded).toEqual([`${LONG_PASTE}\n\n这是补充信息`])
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])
    expect(shell.snapshot.draft).toBe('')
    expect(view.container.querySelector('[data-pasted-snippets]')).toBeNull()
  })

  it('delivers collapsed pasted text on accelerated Ctrl+Enter steering while running with a non-empty queue', async () => {
    const queueRow: InboxState['next-turn'][number] = {
      id: 'q1' as never,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'already queued' }],
    }
    const { textbox, shell, sink } = mountBar({
      running: true,
      busyEnter: 'queue',
      queue: [queueRow],
    })

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
      shell.setDraft('插话补充')
    })

    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true })
      await Promise.resolve()
    })

    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]?.[0]).toBe(`${LONG_PASTE}\n\n插话补充`)
    expect(sink.mock.calls[0]?.[2]).toBe('steer')
  })

  it('submits paste-only collapsed text immediately on Enter and on Send button click', async () => {
    const { view, textbox, shell, sink } = mountBar()

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
    })

    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
      await Promise.resolve()
    })

    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]?.[0]).toBe(LONG_PASTE)
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
      shell.setDraft('点按钮发送')
    })
    const sendButton = view.getByRole('button', { name: zh['input.send'] })
    await act(async () => {
      fireEvent.click(sendButton)
      await Promise.resolve()
    })

    expect(sink).toHaveBeenCalledTimes(2)
    expect(sink.mock.calls[1]?.[0]).toBe(`${LONG_PASTE}\n\n点按钮发送`)
  })

  it('preserves inline reference chips and quotes when submitting alongside collapsed pasted text', async () => {
    const serializeReference = vi.fn(async (_source: string, ref: string) => `<ref:${ref}>`)
    const triggers: InputTriggerController = {
      launcher: createSnapshotStore<string | null>(null),
      lexicon: createSnapshotStore<ReadonlyMap<'/' | '@', readonly string[]>>(new Map()),
      track: () => {},
      arbitrate: () => 'pass',
      onSpace: () => false,
      serializeReference,
      adjudicate: () => Promise.resolve(undefined),
      resolveClaim: () => Promise.resolve(undefined),
      openReference: () => false,
      toggleSource: () => {},
    }
    const { textbox, shell, sink } = mountBar({ inputTriggers: triggers })

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
      shell.addReferences([{
        source: 'files',
        ref: 'docs/report.md',
        label: 'report.md',
        appearance: 'file',
        clipboardText: '@report.md',
      }])
      shell.insertQuote('关键数据摘要')
    })

    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(serializeReference).toHaveBeenCalledWith('files', 'docs/report.md', expect.any(AbortSignal))
    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]?.[0]).toContain(LONG_PASTE)
    expect(sink.mock.calls[0]?.[0]).toContain('<ref:docs/report.md>')
    expect(sink.mock.calls[0]?.[0]).toContain('> 关键数据摘要')
  })

  it('retains pasted chips when submission fails and blocks chip mutation while in-flight', async () => {
    let settle!: (outcome: SubmitOutcome) => void
    const { textbox, shell, sink } = mountBar({
      defaultSink: () => new Promise<SubmitOutcome>((resolve) => { settle = resolve }),
    })

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
      shell.setDraft('重试测试')
    })
    const snippetId = shell.pastedSnippets.getSnapshot()[0]!.id

    act(() => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
    })
    expect(shell.snapshot.phase).toBe('sending')
    expect(shell.addPastedSnippet(LONG_PASTE)).toBe(false)
    expect(shell.updatePastedSnippet(snippetId, 'changed')).toBe(false)
    expect(shell.removePastedSnippet(snippetId)).toBe(false)

    await act(async () => {
      settle({ kind: 'error', text: 'network failed' })
      await Promise.resolve()
    })

    expect(sink).toHaveBeenCalledTimes(1)
    expect(shell.snapshot.phase).toBe('plain')
    expect(shell.pastedSnippets.getSnapshot()).toHaveLength(1)
    expect(shell.snapshot.draft).toBe('重试测试')
  })

  it('passes pasted snippets into claimed and adjudicated slash command args and clears on success', async () => {
    const commandSubmit = vi.fn<CommandClaim['submit']>(async () => ({ kind: 'success' as const }))
    const claim: CommandClaim = { name: 'side', token: '/side ', submit: commandSubmit }
    const triggers: InputTriggerController = {
      launcher: createSnapshotStore<string | null>(null),
      lexicon: createSnapshotStore<ReadonlyMap<'/' | '@', readonly string[]>>(new Map()),
      track: () => {},
      arbitrate: () => 'pass',
      onSpace: () => false,
      serializeReference: async (_s, ref) => ref,
      adjudicate: async () => ({ claim }),
      resolveClaim: async () => claim,
      openReference: () => false,
      toggleSource: () => {},
    }
    const recorded: string[] = []
    const { textbox, shell } = mountBar({
      inputTriggers: triggers,
      recordHistory: (text) => { recorded.push(text) },
    })

    // 1. Claimed command chip + pasted snippet
    act(() => {
      shell.setDraft('/side')
      const rev = shell.snapshot.draftRev
      shell.beginCommand(claim, { start: 0, end: 5, draftRev: rev })
      shell.paste('请帮我总结')
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
    })

    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(commandSubmit).toHaveBeenCalledTimes(1)
    expect(commandSubmit.mock.calls[0]?.[0]).toBe(`${LONG_PASTE}\n\n请帮我总结`)
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])
    expect(recorded[0]).toContain(LONG_PASTE)

    // 2. Unclaimed leading slash line adjudicated to a command + pasted snippet
    act(() => {
      shell.setDraft('/side 核对数字')
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
    })

    await act(async () => {
      fireEvent.keyDown(textbox, { key: 'Enter' })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(commandSubmit).toHaveBeenCalledTimes(2)
    expect(commandSubmit.mock.calls[1]?.[0]).toBe(`${LONG_PASTE}\n\n核对数字`)
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])
  })

  it('supports editing, expanding inline, blank-save removal, direct removal, and ignores whitespace-only pastes', () => {
    expect(shouldCollapsePastedText('\n'.repeat(20))).toBe(false)

    const { view, shell } = mountBar()
    expect(shell.addPastedSnippet('   \n  ')).toBe(false)
    expect(shell.updatePastedSnippet('missing', 'abc')).toBe(false)
    expect(shell.removePastedSnippet('missing')).toBe(false)

    act(() => {
      shell.editor.dispatchCommand(PASTE_COMMAND, createClipboardPasteEvent(LONG_PASTE))
    })

    const chipButton = view.container.querySelector('[data-pasted-snippets] button') as HTMLButtonElement
    act(() => { fireEvent.click(chipButton) })

    const dialog = view.getByRole('dialog')
    const textarea = within(dialog).getByRole('textbox')
    act(() => { fireEvent.change(textarea, { target: { value: '编辑后的长文本' } }) })
    act(() => { fireEvent.click(within(dialog).getByRole('button', { name: zh['pasted.save'] })) })
    expect(shell.pastedSnippets.getSnapshot()[0]?.text).toBe('编辑后的长文本')

    // Reopen and expand inline into the Lexical editor.
    act(() => {
      fireEvent.click(view.container.querySelector('[data-pasted-snippets] button') as HTMLButtonElement)
    })
    const expandDialog = view.getByRole('dialog')
    act(() => { fireEvent.click(within(expandDialog).getByRole('button', { name: zh['pasted.expandInline'] })) })
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])
    expect(shell.snapshot.draft).toBe('编辑后的长文本')

    // Saving blank text in updatePastedSnippet removes the snippet; remove button removes directly.
    act(() => {
      shell.addPastedSnippet(LONG_PASTE)
      shell.addPastedSnippet(`${LONG_PASTE}\n第二段`)
    })
    const [first, second] = shell.pastedSnippets.getSnapshot()
    act(() => {
      expect(shell.updatePastedSnippet(first!.id, '   ')).toBe(true)
    })
    expect(shell.pastedSnippets.getSnapshot().map(item => item.id)).toEqual([second!.id])

    const removeButton = view.getByRole('button', { name: zh['pasted.remove'] })
    act(() => { fireEvent.click(removeButton) })
    expect(shell.pastedSnippets.getSnapshot()).toEqual([])
  })
})
