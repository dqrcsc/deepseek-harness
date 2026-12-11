import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type ImageBlock,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as retry from '../src/index.ts'
import ModelRoutingService from '../src/failover.ts'

type RouteHandler = (options: GenerateOptions) => StreamChunk[]

class MultiRouteAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly handlers = new Map<string, RouteHandler>()
  private readonly modalities = new Map<string, readonly ('text' | 'image')[]>()

  setRoute(
    provider: string,
    model: string,
    handler: RouteHandler,
    inputModalities: readonly ('text' | 'image')[] = ['text'],
  ): void {
    const key = `${provider}/${model}`
    this.handlers.set(key, handler)
    this.modalities.set(key, inputModalities)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const key = `${provider}/${model}`
    return {
      provider,
      id: model,
      name: model,
      inputModalities: [...(this.modalities.get(key) ?? ['text'])],
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const handler = this.handlers.get(`${options.provider}/${options.model}`)
    if (handler === undefined) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'unconfigured mock route', code: 'SERVER_ERROR' } },
      }
      return
    }
    yield* handler(options)
  }
}

function okChunks(text: string, inputTokens = 120, outputTokens = 45, cacheReadTokens = 30): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function errorChunks(code: string, message = 'provider error'): StreamChunk[] {
  return [
    { type: 'finish', reason: { kind: 'error', failure: { message, code } } },
  ]
}

async function mountFailoverHarness(adapter: MultiRouteAdapter, storageDir?: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(retry)
  await ctx.plugin(ModelRoutingService, storageDir === undefined ? {} : { storageDir })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['primary', 'backup-text', 'backup-vision', 'planner'], adapter)
  return ctx
}

describe('ModelRoutingService failover, Plan Mode routing, and usage rollup (WP1)', () => {
  it('switches to fallback route on QUOTA failure, logs request/header change and ignorable failover record, and aggregates usage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-model-routing-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => errorChunks('QUOTA', 'quota exceeded'))
    adapter.setRoute('backup-text', 'm-backup', () => okChunks('recovered from backup', 200, 60, 40))

    const ctx = await mountFailoverHarness(adapter, dir)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: true,
      failoverChain: [{ provider: 'backup-text', model: 'm-backup' }],
      triggerCodes: ['QUOTA', 'RATE_LIMIT', 'SERVER_ERROR'],
      cooldownMs: 60_000,
      autoRestoreAfterPlan: true,
    })

    const observed: SessionEvent[] = []
    ctx.on('session/event', (_session, event) => { observed.push(event) })

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-quota'), { provider: 'primary', model: 'm-primary' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summarize Q1' }] }))
    await agent.whenIdle()

    // Two LLM calls: failed primary, then succeeded backup.
    expect(adapter.requests.map(r => `${r.provider}/${r.model}`)).toEqual([
      'primary/m-primary',
      'backup-text/m-backup',
    ])

    // agent-loop logged a request/header change with startsSeries: true for the fallback attempt.
    const headers = observed.filter((event): event is SessionEvent<'request/header'> => event.type === 'request/header')
    expect(headers).toHaveLength(2)
    expect(headers[1]?.data.reason).toBe('change')
    expect(headers[1]?.data.startsSeries).toBe(true)
    expect(headers[1]?.data.header.config.provider).toBe('backup-text')
    expect(headers[1]?.data.header.config.model).toBe('m-backup')

    // Ignorable plugin failover audit event recorded.
    const failoverRecord = observed.find(event => String(event.type) === 'plugin:model-routing/failover')
    expect(failoverRecord).toMatchObject({
      type: 'plugin:model-routing/failover',
      ignorable: true,
      data: {
        fromProvider: 'primary',
        fromModel: 'm-primary',
        toProvider: 'backup-text',
        toModel: 'm-backup',
        failureCode: 'QUOTA',
      },
    })

    // Final assistant/message attributes actual fallback provider/model.
    const assistantEvent = observed.find((event): event is SessionEvent<'assistant/message'> => event.type === 'assistant/message')
    expect(assistantEvent?.data.message.source).toMatchObject({ provider: 'backup-text', model: 'm-backup' })

    // Primary is now in cooldown and reset clears it.
    expect(ctx.modelRouting.getActiveCooldowns()).toHaveLength(1)
    expect(ctx.modelRouting.resetCooldowns()).toBe(1)
    expect(ctx.modelRouting.getActiveCooldowns()).toHaveLength(0)

    // Usage summary counts both primary failover and backup token consumption.
    const summary = await ctx.modelRouting.getUsageSummary(7)
    expect(summary.totals.requests).toBe(1)
    expect(summary.totals.inputTokens).toBe(200)
    expect(summary.totals.outputTokens).toBe(60)
    expect(summary.totals.cacheReadTokens).toBe(40)
    expect(summary.totals.failovers).toBe(1)
  })

  it('skips text-only fallback routes when the session contains images', async () => {
    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => errorChunks('SERVER_ERROR'), ['text', 'image'])
    adapter.setRoute('backup-text', 'm-text-only', () => okChunks('wrong text-only route'), ['text'])
    adapter.setRoute('backup-vision', 'm-vision', () => okChunks('vision route ok'), ['text', 'image'])

    const ctx = await mountFailoverHarness(adapter)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: true,
      failoverChain: [
        { provider: 'backup-text', model: 'm-text-only' },
        { provider: 'backup-vision', model: 'm-vision' },
      ],
      triggerCodes: ['SERVER_ERROR'],
      cooldownMs: 60_000,
      autoRestoreAfterPlan: true,
    })

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-vision'), { provider: 'primary', model: 'm-primary' })
    const imageBlock: ImageBlock = {
      type: 'image',
      attachment: {
        attachmentId: brandString<ImageBlock['attachment']['attachmentId']>('att-chart'),
        mediaType: 'image/png',
        bytes: 1024,
        width: 800,
        height: 600,
      },
    }
    agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'inspect chart' },
        imageBlock,
      ],
    }))
    await agent.whenIdle()

    expect(adapter.requests.map(r => `${r.provider}/${r.model}`)).toEqual([
      'primary/m-primary',
      'backup-vision/m-vision',
    ])
  })

  it('switches to planModeRoute on Plan Mode enter and restores on exit unless user manually overrode', async () => {
    const adapter = new MultiRouteAdapter()
    const ctx = await mountFailoverHarness(adapter)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: false,
      failoverChain: [],
      triggerCodes: ['QUOTA'],
      cooldownMs: 60_000,
      planModeRoute: { provider: 'planner', model: 'm-reasoner' },
      autoRestoreAfterPlan: true,
    })

    // Case 1: Enter Plan Mode -> auto switch -> Exit Plan Mode -> auto restore.
    const agent1 = await ctx.agentLoop.create(brandString<SessionId>('plan-route-1'), { provider: 'primary', model: 'm-primary' })
    ctx.modelRouting.applyPlanModeTransition(agent1, true)
    expect(agent1.model.current()).toMatchObject({ provider: 'planner', model: 'm-reasoner' })
    ctx.modelRouting.applyPlanModeTransition(agent1, false)
    expect(agent1.model.current()).toMatchObject({ provider: 'primary', model: 'm-primary' })

    // Case 2: Manual user switch during Plan Mode prevents automatic overwrite on exit.
    const agent2 = await ctx.agentLoop.create(brandString<SessionId>('plan-route-2'), { provider: 'primary', model: 'm-primary' })
    ctx.modelRouting.applyPlanModeTransition(agent2, true)
    expect(agent2.model.current()).toMatchObject({ provider: 'planner', model: 'm-reasoner' })
    agent2.model.select({ provider: 'backup-text', model: 'm-manual' })
    ctx.modelRouting.applyPlanModeTransition(agent2, false)
    expect(agent2.model.current()).toMatchObject({ provider: 'backup-text', model: 'm-manual' })
  })
})
