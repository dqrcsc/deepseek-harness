import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import {
  InputSuggestionController,
  analyzeSessionForSuggestion,
  buildInputSuggestionPrompt,
  parseInputSuggestion,
} from '../src/input-suggestion.ts'
import type { HistoryController } from '../src/history/controller.ts'
import { observationData } from './test-remote.ts'

function sessionId(value: string): SessionId {
  return brandString<SessionId>(value)
}

function makeCompletedEvents(): SessionEvent[] {
  return [
    {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    },
    {
      type: 'request/header',
      seq: SessionSeq(1),
      time: 2,
      data: {
        reason: 'initial',
        header: {
          config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 },
          tools: [],
        },
      },
    },
    {
      type: 'user/message',
      seq: SessionSeq(2),
      time: 3,
      surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: '帮我把登录接口的报错修一下' }],
        source: { kind: 'user' },
      }),
    },
    {
      type: 'user/message',
      seq: SessionSeq(3),
      time: 4,
      surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: '[system injected notice should not enter style samples]' }],
        source: { kind: 'time-context', detail: { kind: 'synthetic' } },
      }),
    },
    {
      type: 'assistant/message',
      seq: SessionSeq(4),
      time: 5,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: '已修复空指针问题，接下来要不要跑一下相关单测？' }],
          source: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
        stream: [],
      },
    },
    {
      type: 'turn/end',
      seq: SessionSeq(5),
      time: 6,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]
}

describe('input-suggestion helpers', () => {
  it('extracts route, recent conversation, and same-session human style samples only after completed turn/end', () => {
    const events = makeCompletedEvents()
    const analysis = analyzeSessionForSuggestion(events)
    expect(analysis).not.toBeNull()
    expect(analysis?.turnSeq).toBe(SessionSeq(5))
    expect(analysis?.route).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(analysis?.userStyleSamples).toEqual(['帮我把登录接口的报错修一下'])
    expect(analysis?.recentConversation).toEqual([
      { role: 'user', text: '帮我把登录接口的报错修一下' },
      { role: 'assistant', text: '已修复空指针问题，接下来要不要跑一下相关单测？' },
    ])

    // Mid-turn (turn/start after turn/end) is not eligible.
    expect(analyzeSessionForSuggestion([
      ...events,
      { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
    ])).toBeNull()

    // Non-completed turn/end (interrupted) is not eligible.
    const interrupted = [
      ...events.slice(0, -1),
      { type: 'turn/end' as const, seq: SessionSeq(5), time: 6, data: { turn: 1, reason: { kind: 'interrupted' as const } } },
    ]
    expect(analyzeSessionForSuggestion(interrupted)).toBeNull()
  })

  it('bounds serialized prompt payload within maxInputBytes', () => {
    const analysis = analyzeSessionForSuggestion(makeCompletedEvents())
    expect(analysis).not.toBeNull()
    const built = buildInputSuggestionPrompt(analysis!, 600)
    expect(built.system).toContain('userStyleSamples')
    expect(Buffer.byteLength(built.input, 'utf8')).toBeLessThanOrEqual(600)
  })

  it('sanitizes wrappers, respects 3-line cap, and handles abstain responses', () => {
    expect(parseInputSuggestion('NONE')).toBeNull()
    expect(parseInputSuggestion('none.')).toBeNull()
    expect(parseInputSuggestion('   ')).toBeNull()
    expect(parseInputSuggestion('"跑一下单测看看"')).toBe('跑一下单测看看')
    expect(parseInputSuggestion('预测输入：**好，跑一下单测**')).toBe('好，跑一下单测')
    expect(parseInputSuggestion('```\n第一行\n第二行\n第三行\n第四行\n```')).toBe('第一行\n第二行\n第三行')
  })
})

describe('InputSuggestionController', () => {
  function setupController(
    events: SessionEvent[],
    options: { origin?: SessionHeader['origin']; responseText?: string } = {},
  ) {
    const ctx = new Context()
    const prepareCalls: { provider: string; model: string; reasoningEffort?: ReasoningEffortId }[] = []
    const streamCalls: GenerateOptions[] = []
    const lowEffort = brandString<ReasoningEffortId>('low')
    const highEffort = brandString<ReasoningEffortId>('high')
    const resolvedModel: LlmResolvedModelInfo = {
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      provider: 'deepseek',
      reasoning: { efforts: [{ id: lowEffort, name: 'Low' }, { id: highEffort, name: 'High' }] },
    }

    type PreparedControls = {
      provider: string
      model: string
      maxTokens?: number
      reasoningEffort?: ReasoningEffortId
    }

    const llmMock = {
      prepareCall: vi.fn(async (
        config: PreparedControls,
        _signal: AbortSignal,
        adjust?: (controls: PreparedControls, model: Readonly<LlmResolvedModelInfo>) => PreparedControls,
      ) => {
        const adjusted: PreparedControls = adjust ? adjust({ ...config }, resolvedModel) : config
        prepareCalls.push({
          provider: config.provider,
          model: config.model,
          ...(adjusted.reasoningEffort === undefined ? {} : { reasoningEffort: adjusted.reasoningEffort }),
        })
        return {
          config: adjusted,
          model: resolvedModel,
          stream: async function* (genOptions: GenerateOptions): AsyncIterable<StreamChunk> {
            streamCalls.push(genOptions)
            const text = options.responseText ?? '好，跑一下相关单测看看'
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }),
    }

    Object.assign(ctx, {
      llm: llmMock,
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'fallback-provider', model: 'fallback-model' }),
      },
    })

    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId('s1'),
      createdAt: 1,
      isSeeded: false,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    }
    const observation: SessionObservation = {
      source: 'live',
      header,
      inheritedEventCount: SessionLogOffset(0),
      events,
      cursor: events.length > 0 ? SessionSeq(events.length - 1) : -1,
      ...observationData(header),
      retain: () => observation,
      [Symbol.dispose]: () => {},
    }

    const usingObservation: HistoryController['usingObservation'] = (async (
      _req: { readonly sessionId: SessionId; readonly projection: boolean },
      _signal: AbortSignal,
      cb?: (obs: SessionObservation) => unknown,
    ) => (cb === undefined ? observation : await cb(observation))) as HistoryController['usingObservation']

    const controller = new InputSuggestionController(ctx, { usingObservation })
    return { ctx, controller, prepareCalls, streamCalls, llmMock }
  }

  it('generates with the session model at lowest reasoning effort, caches by turnSeq, and invalidates on turn/start', async () => {
    const events = makeCompletedEvents()
    const { ctx, controller, prepareCalls, streamCalls, llmMock } = setupController(events)

    const first = await controller.suggest(sessionId('s1'), new AbortController().signal)
    expect(first).toEqual({ suggestion: '好，跑一下相关单测看看', turnSeq: SessionSeq(5) })
    expect(prepareCalls).toEqual([{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: brandString<ReasoningEffortId>('low') }])
    expect(streamCalls[0]?.purpose).toBe('input-suggestion')

    // Second call on the same turnSeq hits cache without calling LLM again.
    const second = await controller.suggest(sessionId('s1'), new AbortController().signal)
    expect(second).toEqual(first)
    expect(llmMock.prepareCall).toHaveBeenCalledTimes(1)

    // Starting a new turn invalidates cache.
    ctx.emit('session/event', { id: sessionId('s1') } as Session, {
      type: 'turn/start',
      seq: SessionSeq(6),
      time: 7,
      data: { turn: 2 },
    })
    const third = await controller.suggest(sessionId('s1'), new AbortController().signal)
    expect(third).toEqual(first)
    expect(llmMock.prepareCall).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('skips subagent sessions without calling the model', async () => {
    const { controller, llmMock } = setupController(makeCompletedEvents(), { origin: 'subagent' })
    const result = await controller.suggest(sessionId('s1'), new AbortController().signal)
    expect(result).toEqual({ suggestion: null, turnSeq: null })
    expect(llmMock.prepareCall).not.toHaveBeenCalled()
    controller.dispose()
  })
})
