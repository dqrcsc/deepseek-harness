/** @vitest-environment jsdom */
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelRoutingCard } from '../src/client/ModelRoutingCard.tsx'
import { zh } from '../src/client/locales.ts'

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
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch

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
})
