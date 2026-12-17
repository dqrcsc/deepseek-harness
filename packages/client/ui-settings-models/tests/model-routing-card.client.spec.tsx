/** @vitest-environment jsdom */
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelRoutingCard } from '../src/client/ModelRoutingCard.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const unusedHook = (() => { throw new Error('unused in model routing card test') }) as never
const globalProps: GlobalStandardProps = {
  useSessions: unusedHook,
  useSessionStatus: unusedHook,
  usePanelInfo: selector => selector({ activePanelId: null }),
  useSessionRetainInfo: () => undefined,
  useResource: () => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} }),
  useWorkspaces: unusedHook,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(),
  ...themeHooks(),
}

describe('ModelRoutingCard usage alignment and daily dashboard shortcut', () => {
  it('displays aligned total tokens and cache hit rate and triggers onOpenUsage', async () => {
    const origFetch = globalThis.fetch
    const onOpenUsage = vi.fn()
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      config: {
        failoverEnabled: false,
        failoverChain: [],
        triggerCodes: ['QUOTA'],
        cooldownMs: 180_000,
        autoRestoreAfterPlan: true,
      },
      activeCooldowns: [],
      usage7d: {
        days: 7,
        rows: [
          {
            provider: 'deepseek-official',
            model: 'deepseek-reasoner',
            requests: 4,
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 8_500,
            cacheWriteTokens: 0,
            totalInputTokens: 9_500,
            totalTokens: 10_000,
            cacheHitRate: 8_500 / 9_500,
            failovers: 0,
          },
        ],
      },
      usage30d: { days: 30, rows: [] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    try {
      const { container } = render(
        <ModelRoutingCard
          {...globalProps}
          fetchCatalog={async () => ({ ok: true, value: { groups: [] } })}
          onOpenUsage={onOpenUsage}
          t={key => zh[key]}
        />,
      )

      await waitFor(() => {
        expect(container.querySelector('[data-model-routing-card]')).not.toBeNull()
      })
      expect(container.textContent).toContain('10.0K')
      expect(container.textContent).toContain('89%')

      const openBtn = container.querySelector('[data-model-routing-open-usage]')
      expect(openBtn).not.toBeNull()
      fireEvent.click(openBtn!)
      expect(onOpenUsage).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('dual-displays model alias and real id in usage table and refreshes on catalog invalidation', async () => {
    const origFetch = globalThis.fetch
    let invalidate: (() => void) | undefined
    let alias = 'Writing Main'
    const fetchCatalog = vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [
          { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5-mini', name: alias }] },
          { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
        ],
      },
    }))
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      config: {
        failoverEnabled: true,
        failoverChain: [{ provider: 'openai', model: 'gpt-5-mini' }],
        planModeRoute: { provider: 'openai', model: 'gpt-5-mini' },
        triggerCodes: ['QUOTA'],
        cooldownMs: 60_000,
        autoRestoreAfterPlan: true,
      },
      activeCooldowns: [],
      usage7d: {
        days: 7,
        rows: [
          {
            provider: 'openai',
            model: 'gpt-5-mini',
            requests: 3,
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 0,
            failovers: 0,
          },
          {
            provider: 'deepseek',
            model: 'deepseek-chat',
            requests: 2,
            inputTokens: 500,
            outputTokens: 200,
            cacheReadTokens: 0,
            failovers: 0,
          },
        ],
      },
      usage30d: { days: 30, rows: [] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    try {
      render(
        <ModelRoutingCard
          {...globalProps}
          fetchCatalog={fetchCatalog}
          subscribeCatalogInvalidation={(listener) => {
            invalidate = listener
            return () => { invalidate = undefined }
          }}
          t={key => en[key]}
        />,
      )

      expect(await screen.findByText('Writing Main')).toBeDefined()
      expect(screen.getByText('openai / gpt-5-mini')).toBeDefined()
      expect(screen.getAllByText('deepseek / deepseek-chat')).toHaveLength(1)
      expect(screen.getByLabelText(en['routing.planModel.label']).getAttribute('title'))
        .toBe('OpenAI / Writing Main (openai / gpt-5-mini)')
      expect(screen.getByText('1. OpenAI / Writing Main').getAttribute('title'))
        .toBe('OpenAI / Writing Main (openai / gpt-5-mini)')

      alias = 'Fast Draft'
      await act(async () => { invalidate?.() })
      expect(await screen.findByText('Fast Draft')).toBeDefined()
      expect(screen.getByText('1. OpenAI / Fast Draft').getAttribute('title'))
        .toBe('OpenAI / Fast Draft (openai / gpt-5-mini)')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
