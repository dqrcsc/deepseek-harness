/**
 * Context-aware next-user-input suggestion after a completed turn.
 *
 * Uses the current Session's model route (falling back to the default model
 * selection) with the route's lowest reasoning effort, and grounds style
 * imitation exclusively in human `user/message` entries from the same Session.
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'input-suggestion': true
  }
}

import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createUserMessage,
  type ContextFormed,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type Message,
  type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { HistoryController } from './history/controller.ts'
import type { SessionSuggestInputValue } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-input-suggestion': { kind: 'dsh-input-suggestion' } & ContextFormed
  }
}

/** Timeout reason code for auxiliary input-suggestion model calls. */
export const INPUT_SUGGESTION_TIMEOUT_CODE = 'INPUT_SUGGESTION_TIMEOUT'

/** Default end-to-end deadline for one input-suggestion request, in ms. */
export const DEFAULT_INPUT_SUGGESTION_TIMEOUT_MS = 8_000

/** Default maximum output tokens for one input-suggestion request. */
export const DEFAULT_INPUT_SUGGESTION_MAX_OUTPUT_TOKENS = 128

/** Default maximum UTF-8 bytes of serialized conversation context sent to the model. */
export const DEFAULT_INPUT_SUGGESTION_MAX_INPUT_BYTES = 12_288

const MAX_STYLE_SAMPLES = 8
const MAX_STYLE_SAMPLE_CHARS = 320
const MAX_RECENT_ITEMS = 12
const MAX_FINAL_ASSISTANT_CHARS = 3_600
const MAX_EARLIER_MESSAGE_CHARS = 900
const MAX_SUGGESTION_LINES = 3
const MAX_SUGGESTION_CHARS = 280
const MAX_CACHE_ENTRIES = 64

/** Model route resolved from a Session's logged request header. */
export interface SuggestionModelRoute {
  readonly provider: string
  readonly model: string
}

/** One compact turn item included in the suggestion prompt payload. */
export interface SuggestionConversationItem {
  readonly role: 'user' | 'assistant' | 'tool-error'
  readonly text: string
}

/** Analyzed Session state eligible for a next-input suggestion. */
export interface SessionSuggestionAnalysis {
  /** Sequence number of the latest completed `turn/end` event. */
  readonly turnSeq: SessionSeq
  /** Latest logged model route from `request/header`, when available. */
  readonly route?: SuggestionModelRoute
  /** Historical human messages from this Session only, used to mimic the user's tone. */
  readonly userStyleSamples: readonly string[]
  /** Recent conversation turns ending at the latest completed assistant output. */
  readonly recentConversation: readonly SuggestionConversationItem[]
}

/** Tuning controls for `InputSuggestionController`. */
export interface InputSuggestionOptions {
  /** Maximum UTF-8 bytes in the serialized prompt payload. */
  readonly maxInputBytes?: number
  /** Maximum output tokens requested from the auxiliary model call. */
  readonly maxOutputTokens?: number
  /** End-to-end auxiliary request timeout in milliseconds. */
  readonly timeoutMs?: number
}

interface CachedSuggestion {
  readonly turnSeq: SessionSeq
  readonly suggestion: string | null
}

interface InFlightSuggestion {
  readonly turnSeq: SessionSeq
  readonly controller: AbortController
  readonly promise: Promise<SessionSuggestInputValue>
}

const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:[\s\S]*\S)?)\k<marker>$/u
const QUOTE_WRAPPERS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['「', '」'],
  ['`', '`'],
]
const ABSTAIN_PATTERN = /^(?:none|null|n\/a|no suggestion|无|无需回复)\.?$/iu
const LEADING_LABEL_PATTERN = new RegExp(
  '^(?:next(?:\\s+user)?(?:\\s+(?:input|message|prompt))?'
  + '|suggestion|predicted(?:\\s+input)?'
  + '|建议(?:输入)?|预测(?:输入)?|下一步(?:输入)?)\\s*[:：]\\s*',
  'iu',
)

function truncateText(text: string, maxChars: number, keepTail = false): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  if (keepTail) return `…${trimmed.slice(trimmed.length - (maxChars - 1)).trimStart()}`
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`
}

function selectReasoningEffort(model: Readonly<LlmResolvedModelInfo>): ReasoningEffortId | undefined {
  return model.reasoning?.efforts[0]?.id
}

/**
 * Inspect committed Session events to determine whether the Session just ended
 * a completed turn and extract recent context plus same-Session user style samples.
 * @param events - chronological committed Session events.
 * @returns extracted analysis when eligible, or `null` when mid-turn, failed, or empty.
 */
export function analyzeSessionForSuggestion(
  events: readonly SessionEvent[],
): SessionSuggestionAnalysis | null {
  let lastTurnStartIndex = -1
  let lastTurnEndIndex = -1
  let lastTurnEndSeq: SessionSeq | undefined
  let lastTurnEndCompleted = false
  let route: SuggestionModelRoute | undefined

  const humanMessages: string[] = []
  const conversation: SuggestionConversationItem[] = []
  const toolNames = new Map<string, string>()
  let hasAssistantInLastTurn = false
  let currentTurnHasAssistant = false

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event === undefined) continue
    switch (event.type) {
      case 'request/header':
        route = {
          provider: event.data.header.config.provider,
          model: event.data.header.config.model,
        }
        break
      case 'turn/start':
        lastTurnStartIndex = i
        currentTurnHasAssistant = false
        break
      case 'turn/end':
        lastTurnEndIndex = i
        lastTurnEndSeq = event.seq
        lastTurnEndCompleted = event.data.reason.kind === 'completed'
        hasAssistantInLastTurn = currentTurnHasAssistant
        break
      case 'user/message': {
        if (event.data.source.kind !== 'user') break
        const text = extractTextContent(event.data.content, { separator: '\n' }).trim()
        if (text.length === 0) break
        humanMessages.push(text)
        conversation.push({ role: 'user', text })
        break
      }
      case 'assistant/message': {
        const text = extractTextContent(event.data.message.content, { separator: '\n' }).trim()
        if (text.length === 0) break
        currentTurnHasAssistant = true
        conversation.push({ role: 'assistant', text })
        break
      }
      case 'tool/call':
        toolNames.set(event.data.callId, event.data.name)
        break
      case 'tool/result': {
        if (!event.data.message.isError) break
        const toolName = toolNames.get(event.data.message.toolCallId) ?? 'tool'
        const reason = event.data.error?.reason ?? event.data.error?.code ?? 'error'
        conversation.push({
          role: 'tool-error',
          text: `${toolName}: ${truncateText(reason, 160)}`,
        })
        break
      }
      default:
        break
    }
  }

  if (
    lastTurnEndSeq === undefined
    || !lastTurnEndCompleted
    || lastTurnStartIndex > lastTurnEndIndex
    || humanMessages.length === 0
    || !hasAssistantInLastTurn
  ) {
    return null
  }

  // Prefer natural shorter messages from this session for tone imitation; fall back to truncated samples.
  const naturalSamples = humanMessages.filter(msg => msg.length <= MAX_STYLE_SAMPLE_CHARS)
  const chosenSamples = (naturalSamples.length > 0 ? naturalSamples : humanMessages)
    .slice(-MAX_STYLE_SAMPLES)
    .map(msg => truncateText(msg, MAX_STYLE_SAMPLE_CHARS))

  const sliced = conversation.slice(-MAX_RECENT_ITEMS)
  let lastAssistantIndex = -1
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    if (sliced[i]?.role === 'assistant') {
      lastAssistantIndex = i
      break
    }
  }
  const recentConversation = sliced.map((item, idx): SuggestionConversationItem => ({
    role: item.role,
    text: idx === lastAssistantIndex
      ? truncateText(item.text, MAX_FINAL_ASSISTANT_CHARS, true)
      : truncateText(item.text, MAX_EARLIER_MESSAGE_CHARS),
  }))

  return {
    turnSeq: lastTurnEndSeq,
    ...(route === undefined ? {} : { route }),
    userStyleSamples: chosenSamples,
    recentConversation,
  }
}

/**
 * Build the auxiliary system prompt and bounded JSON-framed user payload.
 * @param analysis - extracted same-Session conversation context and user tone samples.
 * @param maxInputBytes - UTF-8 byte ceiling for the serialized user payload.
 * @returns exact system and user prompt strings.
 */
export function buildInputSuggestionPrompt(
  analysis: SessionSuggestionAnalysis,
  maxInputBytes = DEFAULT_INPUT_SUGGESTION_MAX_INPUT_BYTES,
): { readonly system: string; readonly input: string } {
  const system = [
    'Predict the single most likely next message the user will type into the chat input box right after the assistant\'s latest completed response.',
    'Mimic the user\'s exact voice from userStyleSamples: match their language, tone, directness, formality, punctuation, and phrasing habits. Never sound like an AI assistant or polite template.',
    'Ground the prediction directly in the latest assistant message and recentConversation (for example, confirming a proposed plan, asking to verify/run tests, following up on the next logical step, or answering a clarifying question the assistant just asked).',
    'Output ONLY the predicted user message as plain text, 1 to 3 concise lines maximum.',
    'Do not add quotes, prefixes, labels, Markdown formatting, code fences, bullet wrappers, or explanations.',
    'If the task is clearly finished with no natural next message, or there is not enough signal to make a helpful prediction, output exactly NONE.',
  ].join('\n')

  let recent = [...analysis.recentConversation]
  let samples = [...analysis.userStyleSamples]
  const serialize = (): string =>
    `Predict the user's next message from this JSON context:\n${JSON.stringify({ userStyleSamples: samples, recentConversation: recent })}`

  let input = serialize()
  while (Buffer.byteLength(input, 'utf8') > maxInputBytes && recent.length > 2) {
    recent = recent.slice(1)
    input = serialize()
  }
  while (Buffer.byteLength(input, 'utf8') > maxInputBytes && samples.length > 1) {
    samples = samples.slice(1)
    input = serialize()
  }
  if (Buffer.byteLength(input, 'utf8') > maxInputBytes) {
    const last = recent.at(-1)
    if (last !== undefined) {
      recent = [{ role: last.role, text: truncateText(last.text, 1_200, true) }]
      samples = samples.slice(-2).map(sample => truncateText(sample, 160))
      input = serialize()
    }
  }
  return { system, input }
}

/**
 * Sanitize raw auxiliary model output into a clean 1–3 line plain-text suggestion or `null`.
 * @param raw - raw text assembled from the auxiliary model response.
 * @returns normalized suggestion text, or `null` when abstained or empty.
 */
export function parseInputSuggestion(raw: string): string | null {
  let text = raw.replace(/\r\n?/gu, '\n').trim()
  if (text.length === 0) return null

  // Strip fenced code block wrappers if the model disregarded the plain-text rule.
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/u.exec(text)
  if (fenced?.[1] !== undefined) text = fenced[1].trim()

  text = text.replace(LEADING_LABEL_PATTERN, '').trim()

  for (const [open, close] of QUOTE_WRAPPERS) {
    if (text.length >= open.length + close.length + 1 && text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, text.length - close.length).trim()
      if (!inner.includes(open)) {
        text = inner
        break
      }
    }
  }

  const emphasis = EMPHASIS_WRAPPER.exec(text)?.groups
  if (emphasis?.['marker'] !== undefined && emphasis['inner'] !== undefined && !emphasis['inner'].includes(emphasis['marker'])) {
    text = emphasis['inner'].trim()
  }

  if (text.length === 0 || ABSTAIN_PATTERN.test(text)) return null

  const lines = text
    .split('\n')
    .map(line => line.trimEnd())
    .reduce<string[]>((acc, line) => {
      if (line.trim() === '' && (acc.length === 0 || acc.at(-1) === '')) return acc
      acc.push(line)
      return acc
    }, [])

  while (lines.length > 0 && lines.at(-1) === '') lines.pop()
  if (lines.length === 0) return null

  let normalized = lines.slice(0, MAX_SUGGESTION_LINES).join('\n').trim()
  if (normalized.length > MAX_SUGGESTION_CHARS) {
    normalized = `${normalized.slice(0, MAX_SUGGESTION_CHARS - 1).trimEnd()}…`
  }
  if (normalized.length === 0 || ABSTAIN_PATTERN.test(normalized)) return null
  return normalized
}

/**
 * Race a shared promise against one caller's AbortSignal without aborting the shared work.
 */
async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  using _listener = addAbortListener(signal, () => {
    aborted.reject(signal.reason)
  })
  return await Promise.race([promise, aborted.promise])
}

/**
 * Host controller generating and caching per-Session next-user-input suggestions.
 */
export class InputSuggestionController {
  private readonly maxInputBytes: number
  private readonly maxOutputTokens: number
  private readonly timeoutMs: number
  private readonly cache = new Map<SessionId, CachedSuggestion>()
  private readonly inFlight = new Map<SessionId, InFlightSuggestion>()
  private readonly disposers: (() => void)[] = []

  /**
   * @param ctx - Host context exposing `llm`, `agentDefaultModel`, `sessions`, and `session/event`.
   * @param historyController - passive Session history reader.
   * @param options - optional prompt and execution limits.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: Pick<HistoryController, 'usingObservation'>,
    options: InputSuggestionOptions = {},
  ) {
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_INPUT_SUGGESTION_MAX_INPUT_BYTES
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_INPUT_SUGGESTION_MAX_OUTPUT_TOKENS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_INPUT_SUGGESTION_TIMEOUT_MS

    this.disposers.push(
      this.ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start') {
          this.invalidate(session.id, 'new turn started')
        }
      }),
      this.ctx.on('session/disposed', (session) => {
        this.invalidate(session.id, 'session disposed')
      }),
    )
  }

  /** Abort all in-flight suggestion calls and release event subscriptions. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error('input suggestion controller disposed'))
    }
    this.inFlight.clear()
    this.cache.clear()
  }

  /**
   * Generate or return the cached next-user-input suggestion for the Session's
   * latest completed turn.
   * @param sessionId - target Session id.
   * @param signal - caller cancellation signal.
   * @returns predicted next input bound to the completed `turn/end` sequence number.
   */
  async suggest(sessionId: SessionId, signal: AbortSignal): Promise<SessionSuggestInputValue> {
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    signal.throwIfAborted()

    const inspected = await this.historyController.usingObservation(
      { sessionId, projection: false },
      signal,
      observation => ({
        isSubagent: observation.header.origin === 'subagent',
        analysis: analyzeSessionForSuggestion(observation.events),
      }),
    )

    if (inspected.isSubagent || inspected.analysis === null) {
      return { suggestion: null, turnSeq: null }
    }

    const { analysis } = inspected
    const cached = this.cache.get(sessionId)
    if (cached !== undefined && cached.turnSeq === analysis.turnSeq) {
      return { suggestion: cached.suggestion, turnSeq: cached.turnSeq }
    }

    const active = this.inFlight.get(sessionId)
    if (active !== undefined) {
      if (active.turnSeq === analysis.turnSeq) {
        return awaitWithSignal(active.promise, signal)
      }
      active.controller.abort(new Error('newer completed turn superseded input suggestion'))
      this.inFlight.delete(sessionId)
    }

    const controller = new AbortController()
    const promise = this.generate(sessionId, analysis, controller.signal)
    const entry: InFlightSuggestion = { turnSeq: analysis.turnSeq, controller, promise }
    this.inFlight.set(sessionId, entry)
    void promise.finally(() => {
      if (this.inFlight.get(sessionId) === entry) {
        this.inFlight.delete(sessionId)
      }
    })

    return awaitWithSignal(promise, signal)
  }

  private invalidate(sessionId: SessionId, reason: string): void {
    this.cache.delete(sessionId)
    const active = this.inFlight.get(sessionId)
    if (active !== undefined) {
      active.controller.abort(new Error(reason))
      this.inFlight.delete(sessionId)
    }
  }

  private storeCache(sessionId: SessionId, entry: CachedSuggestion): void {
    this.cache.delete(sessionId)
    this.cache.set(sessionId, entry)
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
  }

  private async generate(
    sessionId: SessionId,
    analysis: SessionSuggestionAnalysis,
    signal: AbortSignal,
  ): Promise<SessionSuggestInputValue> {
    const fallbackRoute = analysis.route ?? this.resolveDefaultRoute()
    const route = this.ctx.get('auxiliaryModel')?.resolveRoute('inputSuggestion', fallbackRoute) ?? fallbackRoute
    if (route === undefined) {
      return { suggestion: null, turnSeq: analysis.turnSeq }
    }

    const { system, input } = buildInputSuggestionPrompt(analysis, this.maxInputBytes)
    const messages: Message[] = [createUserMessage({
      content: [{ type: 'text', text: input }],
      source: { kind: 'dsh-input-suggestion' },
    })]

    try {
      using callDeadline = deadline(signal, this.timeoutMs, INPUT_SUGGESTION_TIMEOUT_CODE)
      const call = await this.ctx.llm.prepareCall(
        { ...route, maxTokens: this.maxOutputTokens },
        callDeadline.signal,
        (controls, model) => {
          const effort = selectReasoningEffort(model)
          return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
        },
      )
      const options: GenerateOptions = deepFreeze({
        ...call.config,
        messages,
        system,
        sessionId,
        purpose: 'input-suggestion',
        signal: callDeadline.signal,
      })
      callDeadline.signal.throwIfAborted()
      const assembler = new BlockAssembler()
      for await (const chunk of call.stream(options)) {
        callDeadline.signal.throwIfAborted()
        assembler.push(chunk)
      }
      callDeadline.signal.throwIfAborted()
      if (assembler.finish.kind !== 'stop' && assembler.finish.kind !== 'max-tokens') {
        return { suggestion: null, turnSeq: analysis.turnSeq }
      }
      const rawText = extractTextContent(assembler.blocks(), { separator: '\n' })
      const suggestion = parseInputSuggestion(rawText)
      this.storeCache(sessionId, { turnSeq: analysis.turnSeq, suggestion })
      return { suggestion, turnSeq: analysis.turnSeq }
    } catch (error: unknown) {
      if (signal.aborted) {
        return { suggestion: null, turnSeq: analysis.turnSeq }
      }
      this.ctx.logger.debug(`session "${sessionId}": input suggestion failed: ${String(error)}`)
      return { suggestion: null, turnSeq: analysis.turnSeq }
    }
  }

  private resolveDefaultRoute(): SuggestionModelRoute | undefined {
    const selection = this.ctx.agentDefaultModel.currentSelection()
    if (selection.provider.length === 0 || selection.model.length === 0) return undefined
    return { provider: selection.provider, model: selection.model }
  }
}
