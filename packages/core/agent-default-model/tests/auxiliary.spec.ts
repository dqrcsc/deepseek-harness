import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import AuxiliaryModelSelectionConfig from '../src/auxiliary.ts'

const roots: Context[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

function stubLlm(ctx: Context, providerIds: readonly string[]): void {
  ctx.provide('llm', {
    listProviders: () => providerIds.map(id => ({ id, name: id })),
  } as never)
}

describe('AuxiliaryModelSelectionConfig', () => {
  it('resolves shared default route, per-purpose overrides, and caller fallback', async () => {
    const ctx = new Context()
    roots.push(ctx)
    stubLlm(ctx, ['deepseek-official', 'openai-fast', 'anthropic-haiku'])

    await ctx.plugin(AuxiliaryModelSelectionConfig, {
      defaultRoute: { provider: 'openai-fast', model: 'gpt-4o-mini' },
      titleRoute: { provider: 'anthropic-haiku', model: 'claude-3-5-haiku' },
    })

    const fallback = { provider: 'deepseek-official', model: 'deepseek-reasoner' }
    expect(ctx.auxiliaryModel?.resolveRoute('title', fallback)).toEqual({
      provider: 'anthropic-haiku',
      model: 'claude-3-5-haiku',
    })
    expect(ctx.auxiliaryModel?.resolveRoute('memoryExtraction', fallback)).toEqual({
      provider: 'openai-fast',
      model: 'gpt-4o-mini',
    })
    expect(ctx.auxiliaryModel?.resolveRoute('inputSuggestion', fallback)).toEqual({
      provider: 'openai-fast',
      model: 'gpt-4o-mini',
    })
  })

  it('falls back safely when configured provider is unavailable or omitted', async () => {
    const ctx = new Context()
    roots.push(ctx)
    stubLlm(ctx, ['deepseek-official'])

    await ctx.plugin(AuxiliaryModelSelectionConfig, {
      defaultRoute: { provider: 'removed-provider', model: 'fast-1' },
      inputSuggestionRoute: { provider: '  ', model: 'bad' },
    })

    const fallback = { provider: 'deepseek-official', model: 'deepseek-chat' }
    expect(ctx.auxiliaryModel?.resolveRoute('memoryExtraction', fallback)).toEqual(fallback)
    expect(ctx.auxiliaryModel?.resolveRoute('inputSuggestion', fallback)).toEqual(fallback)
    expect(ctx.auxiliaryModel?.resolveRoute('title', undefined)).toBeUndefined()
  })
})
