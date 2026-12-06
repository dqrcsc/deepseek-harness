// @vitest-environment jsdom
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import {
  MutableSessionEventSource,
  type SessionFace,
  type SessionListState,
  type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { $getSelection, $isRangeSelection, KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND, UNDO_COMMAND } from 'lexical'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { installDraftKeymap } from '../src/client/input/editor/view-binding.ts'
import {
  DOUBLE_ENTER_WINDOW_MS,
  POST_ACCEPT_SUBMIT_COOLDOWN_MS,
  SessionInputSuggestionController,
} from '../src/client/input/input-suggestion.ts'
import { ComposerSubmissionPolicy } from '../src/client/input/submission-policy.ts'
import { InputSuggestionRow, type InputSuggestionRowProps } from '../src/client/settings/InputSuggestionRow.tsx'
import { DraftEditor } from '../src/client/input/editor/DraftEditor.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { SubmitOutcome } from '../src/client/contract/input.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

function makeSessionFace(options: {
  running?: boolean
  subagent?: SessionSnapshot['subagent']
  suggestInput?: SessionFace['suggestInput']
} = {}) {
  const snapshot = createSnapshotStore<SessionSnapshot>({
    sessionId: brandString<SessionId>('s1'),
    openState: 'open',
    openError: null,
    running: options.running ?? false,
    removed: false,
    blank: false,
    subagent: options.subagent ?? null,
    promptError: null,
    historyLoadStatus: 'idle',
    loadingOlder: false,
    hasMore: false,
    historyWasPartial: false,
    pendingSubmissions: [],
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
  })

  const face: SessionFace = {
    sessionId: brandString<SessionId>('s1'),
    projections: { faceOf: () => createSnapshotStore(undefined) },
    beginSubmission: () => ({ requestId: brandString<SessionRequestId>('r1'), abandon: () => {} }),
    prompt: () => Promise.resolve({ ok: true, value: { accepted: true } }),
    readAttachment: attachment => Promise.resolve({ ok: true, value: { attachment, data: new Uint8Array() } }),
    updateQueue: () => Promise.resolve({ ok: true, value: { accepted: true } }),
    cancel: () => Promise.resolve({ ok: true, value: { accepted: true } }),
    rename: () => Promise.resolve({ ok: true, value: { title: 't', seq: SessionSeq(1) } }),
    loadOlder: () => Promise.resolve(),
    consumeOlder: () => false,
    loadThrough: () => Promise.resolve(),
    command: () => Promise.resolve({ ok: true, value: { matched: false } }),
    ...(options.suggestInput === undefined ? {} : { suggestInput: options.suggestInput }),
    getSnapshot: () => snapshot.getSnapshot(),
    subscribe: listener => snapshot.subscribe(listener),
  }
  return { face, snapshot }
}

function completedEvents(turnSeq = 5): MutableSessionEventSource {
  const events = new MutableSessionEventSource()
  events.replace([
    { type: 'event', event: { type: 'turn/start', seq: SessionSeq(turnSeq - 1), time: 1, data: { turn: 1 } } },
    { type: 'event', event: { type: 'turn/end', seq: SessionSeq(turnSeq), time: 2, data: { turn: 1, reason: { kind: 'completed' } } } },
  ], false)
  return events
}

describe('SessionInputSuggestionController', () => {
  it('fetches when mounted and enabled, supports double-Enter with cooldown, Tab accept, and Escape dismiss', async () => {
    let clock = 1_000
    const accepted: string[] = []
    const suggestInput = vi.fn(async () => ({
      ok: true as const,
      value: { suggestion: '跑一下单测\n顺便看看覆盖率', turnSeq: SessionSeq(5) },
    }))
    const { face } = makeSessionFace({ suggestInput })
    const events = completedEvents(5)
    const enabled = createSnapshotStore(true)

    const controller = new SessionInputSuggestionController({
      session: face,
      events,
      enabled,
      onAccept: (text) => { accepted.push(text) },
      now: () => clock,
    })
    onTestFinished(() => { controller.dispose() })

    // Not fetched until a composer view binds.
    expect(suggestInput).not.toHaveBeenCalled()
    const unbind = controller.bindView()
    await setImmediate()
    expect(suggestInput).toHaveBeenCalledTimes(1)
    expect(controller.state.getSnapshot()).toEqual({
      text: '跑一下单测\n顺便看看覆盖率',
      turnSeq: SessionSeq(5),
      armed: false,
    })

    // First Enter arms without accepting.
    expect(controller.handleEnter(true)).toBe('armed')
    expect(controller.state.getSnapshot().armed).toBe(true)
    expect(accepted).toEqual([])

    // Second Enter within window accepts and starts brief submit cooldown.
    clock += 200
    expect(controller.handleEnter(true)).toBe('accepted')
    expect(accepted).toEqual(['跑一下单测\n顺便看看覆盖率'])
    expect(controller.state.getSnapshot().text).toBeNull()

    // Stray 3rd Enter within cooldown is swallowed (even when draft is now non-empty).
    clock += 50
    expect(controller.handleEnter(false)).toBe('cooldown')

    // After cooldown expires, Enter passes through to normal submit.
    clock += POST_ACCEPT_SUBMIT_COOLDOWN_MS
    expect(controller.handleEnter(false)).toBe('pass')
    unbind()
  })

  it('respects the enabled toggle and clears suggestions immediately when turned off', async () => {
    const suggestInput = vi.fn(async () => ({
      ok: true as const,
      value: { suggestion: '继续下一步', turnSeq: SessionSeq(5) },
    }))
    const { face } = makeSessionFace({ suggestInput })
    const events = completedEvents(5)
    const enabled = createSnapshotStore(false)

    const controller = new SessionInputSuggestionController({
      session: face,
      events,
      enabled,
      onAccept: () => {},
    })
    onTestFinished(() => { controller.dispose() })
    const unbind = controller.bindView()
    await setImmediate()
    expect(suggestInput).not.toHaveBeenCalled()

    // Enabling fetches immediately.
    enabled.set(true)
    await setImmediate()
    expect(suggestInput).toHaveBeenCalledTimes(1)
    expect(controller.state.getSnapshot().text).toBe('继续下一步')

    // Disabling immediately clears the visible suggestion.
    enabled.set(false)
    expect(controller.state.getSnapshot().text).toBeNull()
    unbind()
  })

  it('disarms after double-Enter timeout and supports one-key Tab accept and Escape dismiss', async () => {
    let clock = 5_000
    const accepted: string[] = []
    const suggestInput = vi.fn(async () => ({
      ok: true as const,
      value: { suggestion: '提交一下代码', turnSeq: SessionSeq(5) },
    }))
    const { face } = makeSessionFace({ suggestInput })
    const events = completedEvents(5)

    const controller = new SessionInputSuggestionController({
      session: face,
      events,
      enabled: createSnapshotStore(true),
      onAccept: (text) => { accepted.push(text) },
      now: () => clock,
    })
    onTestFinished(() => { controller.dispose() })
    const unbind = controller.bindView()
    await setImmediate()

    // First Enter arms; after window expires, next Enter re-arms instead of accepting.
    expect(controller.handleEnter(true)).toBe('armed')
    clock += DOUBLE_ENTER_WINDOW_MS + 50
    expect(controller.handleEnter(true)).toBe('armed')
    expect(accepted).toEqual([])

    // Tab accepts immediately in one press.
    expect(controller.accept(true)).toBe(true)
    expect(accepted).toEqual(['提交一下代码'])

    // New turn produces a new suggestion that Escape can dismiss.
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 3, data: { turn: 2 } } })
    suggestInput.mockResolvedValueOnce({
      ok: true,
      value: { suggestion: '再看一下日志', turnSeq: SessionSeq(7) },
    })
    events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(7), time: 4, data: { turn: 2, reason: { kind: 'completed' } } } })
    await setImmediate()
    expect(controller.state.getSnapshot().text).toBe('再看一下日志')
    expect(controller.dismiss()).toBe(true)
    expect(controller.state.getSnapshot().text).toBeNull()
    unbind()
  })
})

describe('composer keymap integration for ghost suggestions', () => {
  it('fills draft on double-Enter or Tab with caret at end and undo support, ignoring repeat Enter', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const submitted: string[] = []
    const suggestInput = vi.fn(async () => ({
      ok: true as const,
      value: { suggestion: '帮我跑一下测试\n确认没有回归', turnSeq: SessionSeq(5) },
    }))
    const { face } = makeSessionFace({ suggestInput })
    const events = completedEvents(5)
    const shell = new SessionInputShell({
      actx: ctx,
      sessionFace: face,
      events,
      inputSuggestionEnabled: createSnapshotStore(true),
      defaultSink: async (text) => {
        submitted.push(text)
        return { kind: 'success' } satisfies SubmitOutcome
      },
      commandAttachments: { serialize: () => Promise.resolve([]), release: () => {}, unsupportedNotice: token => token },
    })
    onTestFinished(() => { shell.dispose() })

    const rootEl = document.createElement('div')
    rootEl.contentEditable = 'true'
    document.body.appendChild(rootEl)
    onTestFinished(() => { rootEl.remove() })
    shell.editor.setRootElement(rootEl)

    const gate = {
      current: {
        locked: false,
        machineBusy: false,
        canSteerQueue: false,
        running: false,
        steeringAvailable: false,
        busyEnter: 'queue' as const,
        intakeFiles: () => {},
        uploadsPending: false,
        uploadsHeldText: '',
        showToast: () => {},
        canAcceptDrop: false,
      },
    }
    const unbindKeymap = installDraftKeymap(shell.editor, shell, gate)
    const unbindView = shell.bindSuggestionView()
    onTestFinished(() => { unbindKeymap(); unbindView() })
    await setImmediate()

    expect(shell.ghostSuggestion.getSnapshot().text).toBe('帮我跑一下测试\n确认没有回归')

    // Held-down repeated Enter is ignored.
    shell.editor.dispatchCommand(KEY_ENTER_COMMAND, new KeyboardEvent('keydown', { key: 'Enter', repeat: true }))
    expect(shell.ghostSuggestion.getSnapshot().armed).toBe(false)

    // 1st Enter arms; 2nd Enter fills draft and puts caret at the very end.
    shell.editor.dispatchCommand(KEY_ENTER_COMMAND, new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(shell.ghostSuggestion.getSnapshot().armed).toBe(true)
    expect(shell.snapshot.draft).toBe('')

    shell.editor.dispatchCommand(KEY_ENTER_COMMAND, new KeyboardEvent('keydown', { key: 'Enter' }))
    await setImmediate()
    expect(shell.snapshot.draft).toBe('帮我跑一下测试\n确认没有回归')
    expect(submitted).toEqual([])

    const caretAtEnd = shell.editor.getEditorState().read(() => {
      const selection = $getSelection()
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false
      return selection.anchor.getNode().getTextContent() === '确认没有回归'
        && selection.anchor.offset === '确认没有回归'.length
    })
    expect(caretAtEnd).toBe(true)

    // Undo restores empty draft.
    shell.editor.dispatchCommand(UNDO_COMMAND, undefined)
    await setImmediate()
    expect(shell.snapshot.draft).toBe('')

    // Next turn: verify plain Tab accepts and Escape dismisses.
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(6), time: 3, data: { turn: 2 } } })
    suggestInput.mockResolvedValueOnce({
      ok: true,
      value: { suggestion: '按方案一直接改', turnSeq: SessionSeq(7) },
    })
    events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(7), time: 4, data: { turn: 2, reason: { kind: 'completed' } } } })
    await setImmediate()

    shell.editor.dispatchCommand(KEY_TAB_COMMAND, new KeyboardEvent('keydown', { key: 'Tab' }))
    await setImmediate()
    expect(shell.snapshot.draft).toBe('按方案一直接改')

    // Escape dismisses when a new suggestion is visible.
    shell.setDraft('')
    events.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(8), time: 5, data: { turn: 3 } } })
    suggestInput.mockResolvedValueOnce({
      ok: true,
      value: { suggestion: '先这样吧', turnSeq: SessionSeq(9) },
    })
    events.append({ type: 'event', event: { type: 'turn/end', seq: SessionSeq(9), time: 6, data: { turn: 3, reason: { kind: 'completed' } } } })
    await setImmediate()
    expect(shell.ghostSuggestion.getSnapshot().text).toBe('先这样吧')
    shell.editor.dispatchCommand(KEY_ESCAPE_COMMAND, new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(shell.ghostSuggestion.getSnapshot().text).toBeNull()
  })
})

describe('InputSuggestionRow and DraftEditor ghost rendering', () => {
  it('renders enabled by default and toggles the persisted setting via Switch', () => {
    const policy = new ComposerSubmissionPolicy()
    const setInputSuggestion = vi.fn((enabled: boolean) => { policy.setInputSuggestion(enabled) })
    const props: InputSuggestionRowProps = {
      usePanelInfo: selector => selector({ activePanelId: null }),
      useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({
        ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
      })),
      useSessionStatus: bindSnapshotSelector(createSnapshotStore<SessionStatusSnapshot>(new Map())),
      useSessionRetainInfo: () => undefined,
      useResource,
      useWorkspaces: bindSnapshotSelector(createSnapshotStore<WorkspaceSnapshot>({
        items: [], archivedSessionIds: [], pinnedSessionIds: [], trashedSessionIds: [], state: 'idle', phase: 'ready', error: null,
      })),
      ...allowAllAccess,
      useContextMenu: contextMenuHook(),
      ...responsiveHooks(),
      ...themeHooks(),
      useInputSuggestion: bindSnapshotSelector(policy.inputSuggestion),
      setInputSuggestion,
      t: makeTranslate(en),
    }

    render(<InputSuggestionRow {...props} />)
    const toggle = screen.getByRole('switch', { name: 'Predictive input suggestions' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    expect(setInputSuggestion).toHaveBeenCalledWith(false)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    act(() => { policy.setInputSuggestion(true) })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('renders multi-line ghost suggestion with subtle cue and armed state in DraftEditor', () => {
    const css = {
      scroll: 'scroll',
      grow: 'grow',
      growSuggestion: 'growSuggestion',
      input: 'input',
      inputDisabled: 'inputDisabled',
      placeholder: 'placeholder',
      suggestionPlaceholder: 'suggestionPlaceholder',
      suggestionPlaceholderArmed: 'suggestionPlaceholderArmed',
      suggestionBody: 'suggestionBody',
      suggestionCue: 'suggestionCue',
      suggestionCueArmed: 'suggestionCueArmed',
    }
    const { rerender } = render(
      <DraftEditor
        classNames={css}
        editor={null}
        scrollRef={{ current: null }}
        editable
        editorDisabled={false}
        phase="plain"
        placeholderText="Ask anything"
        placeholderSessionId={brandString<SessionId>('s1')}
        renderSlotChain={(_name, _owner, opts) => opts?.fallback ?? null}
        ariaLabel="Message"
        workspaceTrigger={false}
        workspacePickerOpen={false}
        onWorkspaceKeyDown={() => {}}
        hint={null}
        showPlaceholder
        ghostSuggestionText={'跑一下单测\n顺便看看有没有报错'}
        ghostSuggestionArmed={false}
        ghostSuggestionCue={zh['input.suggestionHint']}
      />,
    )

    const ghost = document.querySelector('[data-composer-ghost-suggestion]')
    expect(ghost).not.toBeNull()
    expect(ghost?.textContent).toContain('跑一下单测')
    expect(ghost?.textContent).toContain('Tab 或双击 Enter 填入')
    expect(ghost?.getAttribute('data-armed')).toBeNull()

    rerender(
      <DraftEditor
        classNames={css}
        editor={null}
        scrollRef={{ current: null }}
        editable
        editorDisabled={false}
        phase="plain"
        placeholderText="Ask anything"
        placeholderSessionId={brandString<SessionId>('s1')}
        renderSlotChain={(_name, _owner, opts) => opts?.fallback ?? null}
        ariaLabel="Message"
        workspaceTrigger={false}
        workspacePickerOpen={false}
        onWorkspaceKeyDown={() => {}}
        hint={null}
        showPlaceholder
        ghostSuggestionText={'跑一下单测\n顺便看看有没有报错'}
        ghostSuggestionArmed
        ghostSuggestionCue={zh['input.suggestionArmed']}
      />,
    )

    const armedGhost = document.querySelector('[data-composer-ghost-suggestion]')
    expect(armedGhost?.getAttribute('data-armed')).toBe('true')
    expect(armedGhost?.textContent).toContain('再按一次 Enter 填入')
  })
})
