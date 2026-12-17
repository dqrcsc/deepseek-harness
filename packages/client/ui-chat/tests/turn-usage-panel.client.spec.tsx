// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { TurnUsagePanel } from '../src/client/chat/TurnUsagePanel.tsx'
import { createChatModelLabelStore, EMPTY_CHAT_MODEL_LABELS, formatTurnUsageRoute } from '../src/client/model-labels.ts'
import type { TurnTokenUsage } from '../src/client/contract/chat-nodes.ts'
import { en } from '../src/client/locale.ts'

const t = makeTranslate(en, commonEn)

afterEach(cleanup)

describe('TurnUsagePanel', () => {
  it('shows an icon-and-total pill and opens the usage dialog on click', () => {
    const usage: TurnTokenUsage = {
      uncachedInputTokens: 5_060,
      cacheReadTokens: 4_940,
      cacheWriteTokens: 0,
      outputTokens: 5_800,
      reasoningTokens: 42,
      totalTokens: 15_800,
      routes: [{ provider: 'deepseek', model: 'deepseek-chat' }],
    }
    const view = render(<TurnUsagePanel usage={usage} t={t} />)

    const trigger = view.getByRole('button')
    expect(trigger.textContent).toBe('Usage 15.8K tok')
    expect(trigger.querySelector('svg')).not.toBeNull()
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('dialog')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const dialog = view.getByRole('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('Turn usage')
    // Portaled out of the trigger's row, with a heading row carrying the total.
    expect(dialog.parentElement).toBe(document.body)
    expect(dialog.firstChild?.textContent).toBe('Turn usage15,800 tok')
    const details = dialog.querySelector('[data-turn-usage-details]') as HTMLElement
    expect(details).toBeTruthy()
    expect(details.textContent).toContain('Provider / modeldeepseek/deepseek-chat')
    expect(details.textContent).toContain('Cache hit49.4%')
    expect(details.textContent).toContain('Uncached input5,060 tok')
    expect(details.textContent).toContain('Cached input4,940 tok')
    expect(details.textContent).toContain('Cache write0 tok')
    expect(details.textContent).toContain('Output5,800 tok (42 tok reasoning)')
    expect(details.textContent).not.toContain('Total')
  })

  it('omits unavailable optional facts instead of inventing values', () => {
    const usage: TurnTokenUsage = {
      uncachedInputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
    }
    const view = render(<TurnUsagePanel usage={usage} t={t} />)

    const trigger = view.getByRole('button')
    expect(trigger.textContent).toBe('Usage 150 tok')
    fireEvent.click(trigger)
    expect(view.queryByText('Provider / model')).toBeNull()
    expect(view.queryByText('Cache hit')).toBeNull()
    expect(view.queryByText('Cached input')).toBeNull()
    expect(view.queryByText('Cache write')).toBeNull()
    expect(view.queryByText(/reasoning/)).toBeNull()
  })

  it('keeps a partial cache hit below 100 in the dialog and closes on Escape or outside pointerdown', () => {
    const usage: TurnTokenUsage = {
      uncachedInputTokens: 1,
      cacheReadTokens: 999,
      outputTokens: 100,
      totalTokens: 1_100,
    }
    const view = render(<TurnUsagePanel usage={usage} t={t} />)
    const trigger = view.getByRole('button')
    // The pill carries the compact total; cache-hit rate and exact token
    // counts stay in the dialog.
    expect(trigger.textContent).toBe('Usage 1.1K tok')

    fireEvent.click(trigger)
    const dialog = view.getByRole('dialog')
    expect(dialog.textContent).toContain('Cache hit99.9%')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.queryByRole('dialog')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    // A pointerdown inside the panel keeps it open; one outside closes it.
    fireEvent.pointerDown(view.getByRole('dialog'))
    expect(view.queryByRole('dialog')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(view.queryByRole('dialog')).toBeNull()
  })

  it('closes on an outside click without pointerdown, as keyboard activation elsewhere fires', () => {
    const view = render(<TurnUsagePanel usage={{ uncachedInputTokens: 1, outputTokens: 1, totalTokens: 2 }} t={t} />)
    fireEvent.click(view.getByRole('button'))
    fireEvent.click(view.getByRole('dialog'))
    expect(view.queryByRole('dialog')).toBeTruthy()
    fireEvent.click(document.body)
    expect(view.queryByRole('dialog')).toBeNull()
  })

  it('dual-displays model alias and real provider/model when catalog alias is present', () => {
    expect(formatTurnUsageRoute({ provider: 'my-relay', model: 'gpt-5.2' }, { 'my-relay/gpt-5.2': '主力写作' }))
      .toBe('主力写作 (my-relay/gpt-5.2)')
    expect(formatTurnUsageRoute({ provider: 'deepseek', model: 'deepseek-chat' }, { 'deepseek/deepseek-chat': 'deepseek-chat' }))
      .toBe('deepseek/deepseek-chat')
    expect(formatTurnUsageRoute({ provider: 'deepseek', model: 'deepseek-chat' }))
      .toBe('deepseek/deepseek-chat')

    const ensureModelLabels = vi.fn()
    const view = render(
      <TurnUsagePanel
        usage={{
          uncachedInputTokens: 800,
          outputTokens: 400,
          totalTokens: 1_200,
          routes: [
            { provider: 'my-relay', model: 'gpt-5.2' },
            { provider: 'deepseek', model: 'deepseek-chat' },
          ],
        }}
        modelLabels={{ 'my-relay/gpt-5.2': '主力写作' }}
        ensureModelLabels={ensureModelLabels}
        t={t}
      />,
    )
    expect(ensureModelLabels).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button'))
    const details = view.getByRole('dialog').querySelector('[data-turn-usage-details]') as HTMLElement
    expect(details.textContent).toContain('Provider / model主力写作 (my-relay/gpt-5.2), deepseek/deepseek-chat')
  })
})

describe('createChatModelLabelStore', () => {
  it('resolves remote.models through ctx.get without requiring inject and refreshes on mount and invalidation', async () => {
    const root = new Context()
    const listeners = new Map<string, Set<() => void>>()
    root.provide('remote', {
      $on: (event: string, listener: () => void) => {
        let set = listeners.get(event)
        if (set === undefined) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(listener)
        return () => { set.delete(listener) }
      },
    } as never)

    let storeHandle: ReturnType<typeof createChatModelLabelStore> | undefined
    const consumer = root.plugin({
      inject: ['remote'],
      apply(ctx) {
        storeHandle = createChatModelLabelStore(ctx)
        ctx.effect(() => () => { storeHandle?.dispose() })
      },
    })
    await consumer.await()
    expect(storeHandle).toBeDefined()

    // Calling ensureLoaded before remote.models exists degrades silently without throwing.
    storeHandle!.ensureLoaded()
    expect(storeHandle!.store.getSnapshot()).toEqual(EMPTY_CHAT_MODEL_LABELS)

    // Mounting remote.models later triggers reactive loading through ctx.inject(['remote.models']).
    const catalog = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        value: {
          groups: [{
            id: 'my-relay',
            models: [
              { id: 'gpt-5.2', name: '主力写作' },
              { id: 'deepseek-chat', name: 'deepseek-chat' },
            ],
          }],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          groups: [{
            id: 'my-relay',
            models: [{ id: 'gpt-5.2', name: '代码审查' }],
          }],
        },
      })
    root.reflect.provide('remote.models', { catalog })

    await vi.waitFor(() => {
      expect(storeHandle!.store.getSnapshot()).toEqual({ 'my-relay/gpt-5.2': '主力写作' })
    })
    expect(catalog).toHaveBeenCalledTimes(1)

    // Invalidation event reloads aliases.
    for (const listener of listeners.get('llm/models-updated') ?? []) listener()
    await vi.waitFor(() => {
      expect(storeHandle!.store.getSnapshot()).toEqual({ 'my-relay/gpt-5.2': '代码审查' })
    })
    expect(catalog).toHaveBeenCalledTimes(2)

    await root.fiber.dispose()
  })
})
