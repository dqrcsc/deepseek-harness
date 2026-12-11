// @vitest-environment jsdom
/** Client tests for ReinsChangelogSource, ReinsChangelogModal, and ReinsUpdateModal pre-update preview. */
import { useSyncExternalStore } from 'react'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReinsChangelogAction, ReinsChangelogRelease } from '../src/changelog.ts'
import { zh } from '../src/client/locales.ts'
import { ReinsChangelogModal } from '../src/client/ReinsChangelogModal.tsx'
import { ReinsUpdateModal } from '../src/client/ReinsUpdateModal.tsx'
import {
  REINS_CHANGELOG_STORAGE_KEY,
  ReinsChangelogSource,
  type ReinsChangelogStorage,
  type ReinsChangelogView,
} from '../src/client/reins-changelog-source.ts'
import { ReinsUpdateSource, type ReinsUpdateView } from '../src/client/reins-update-source.ts'

afterEach(() => {
  cleanup()
})

const zhDictionary: Readonly<Record<string, string>> = zh

function t(key: string, params?: Readonly<Record<string, unknown>>): string {
  let template = zhDictionary[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    }
  }
  return template
}

const unusedHook = (() => { throw new Error('unused in changelog client test') }) as never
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

function makeMemoryStorage(initial: Record<string, string> = {}): ReinsChangelogStorage & { readonly map: Map<string, string> } {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
  }
}

const SAMPLE_RELEASES: readonly ReinsChangelogRelease[] = [
  {
    version: 'v1.3.1',
    date: '2026-12-11',
    title: { zh: '更新日志弹窗', en: 'Changelog dialog' },
    summary: { zh: '升级前后都能看到新版变化。', en: 'See release highlights before and after updates.' },
    highlights: [
      {
        id: 'h-feat',
        kind: 'feature',
        title: { zh: '新版亮点直达', en: 'What\'s New shortcuts' },
        description: { zh: '一键跳转到新功能设置页。', en: 'Jump right into new settings.' },
        action: { kind: 'open-settings', sectionId: 'models', label: { zh: '去配置模型', en: 'Configure models' } },
      },
      {
        id: 'h-unavailable',
        kind: 'improvement',
        title: { zh: '记忆一键打开', en: 'Open Memory' },
        description: { zh: '仅在记忆模块挂载时展示按钮。', en: 'Hidden when memory module is absent.' },
        action: { kind: 'open-memory', label: { zh: '打开记忆中心', en: 'Open Memory Center' } },
      },
    ],
  },
  {
    version: 'v1.2.1',
    date: '2026-12-11',
    title: { zh: '修复粘贴丢失', en: 'Fix paste loss' },
    summary: { zh: '修复折叠长文本发送丢失。', en: 'Preserve collapsed long pastes.' },
    highlights: [
      {
        id: 'h-fix',
        kind: 'fix',
        title: { zh: '插话粘贴保留原文', en: 'Keep pasted text on steer' },
        description: { zh: '回车插话完整保留折叠内容。', en: 'Keeps pasted snippet on Enter.' },
        action: { kind: 'none' },
      },
    ],
  },
]

function makeUseChangelog(source: ReinsChangelogSource) {
  return <T,>(selector: (value: ReinsChangelogView) => T): T =>
    useSyncExternalStore(listener => source.store.subscribe(listener), () => selector(source.store.getSnapshot()))
}

describe('ReinsChangelogModal and ReinsUpdateModal preview (v1.3.1)', () => {
  it('auto-opens What\'s New after upgrade, executes available actions, hides unavailable ones, and persists watermark', () => {
    const storage = makeMemoryStorage({ [REINS_CHANGELOG_STORAGE_KEY]: 'v1.2.1' })
    const source = new ReinsChangelogSource({ releases: SAMPLE_RELEASES, storage })
    const ran: ReinsChangelogAction[] = []

    // Suppressed during onboarding or busy modal; opens once clear.
    source.evaluateAutoOpen({ currentVersion: 'v1.3.1', onboardingActive: false, hasExistingSessions: true, modalBusy: true })
    expect(source.store.getSnapshot().open).toBe(false)

    source.evaluateAutoOpen({ currentVersion: 'v1.3.1', onboardingActive: false, hasExistingSessions: true, modalBusy: false })
    expect(source.store.getSnapshot().open).toBe(true)
    expect(source.store.getSnapshot().mode).toBe('whats-new')

    render(
      <ReinsChangelogModal
        {...globalProps}
        t={t}
        useChangelog={makeUseChangelog(source)}
        useLocale={selector => selector('zh')}
        close={() => { source.closeAndMarkSeen() }}
        switchToHistory={() => { source.switchToHistory() }}
        canRunAction={action => action.kind === 'open-settings'}
        runAction={(action) => {
          source.markSeenAndClose()
          ran.push(action)
        }}
      />,
    )

    expect(screen.getByText('新版亮点')).toBeTruthy()
    expect(screen.getByText('新版亮点直达')).toBeTruthy()
    // Available action is rendered; unavailable memory action button is hidden.
    const actionBtn = screen.getByRole('button', { name: '去配置模型' })
    expect(screen.queryByRole('button', { name: '打开记忆中心' })).toBeNull()

    fireEvent.click(actionBtn)
    expect(ran).toHaveLength(1)
    expect(ran[0]).toMatchObject({ kind: 'open-settings', sectionId: 'models' })
    expect(storage.map.get(REINS_CHANGELOG_STORAGE_KEY)).toBe('v1.3.1')
    expect(source.store.getSnapshot().open).toBe(false)

    // Re-evaluating on the same version will not pop up again.
    const source2 = new ReinsChangelogSource({ releases: SAMPLE_RELEASES, storage })
    source2.evaluateAutoOpen({ currentVersion: 'v1.3.1', onboardingActive: false, hasExistingSessions: true, modalBusy: false })
    expect(source2.store.getSnapshot().open).toBe(false)
  })

  it('supports switching to full history mode and filtering by kind with Current/NEW badges', () => {
    const storage = makeMemoryStorage({ [REINS_CHANGELOG_STORAGE_KEY]: 'v1.2.1' })
    const source = new ReinsChangelogSource({ releases: SAMPLE_RELEASES, storage })
    source.openHistory('v1.3.1')

    render(
      <ReinsChangelogModal
        {...globalProps}
        t={t}
        useChangelog={makeUseChangelog(source)}
        useLocale={selector => selector('zh')}
        close={() => { source.closeAndMarkSeen() }}
        switchToHistory={() => { source.switchToHistory() }}
        canRunAction={() => false}
        runAction={() => {}}
      />,
    )

    expect(screen.getByText('更新日志')).toBeTruthy()
    expect(document.querySelector('[data-changelog-current]')).not.toBeNull()
    expect(document.querySelector('[data-changelog-new]')).not.toBeNull()
    expect(screen.getByText('新版亮点直达')).toBeTruthy()
    expect(screen.getByText('插话粘贴保留原文')).toBeTruthy()

    // Filter to Fixes only -> hides feature release, shows fix release.
    fireEvent.click(screen.getByRole('tab', { name: '问题修复' }))
    expect(screen.queryByText('新版亮点直达')).toBeNull()
    expect(screen.getByText('插话粘贴保留原文')).toBeTruthy()
  })

  it('renders pendingReleases in ReinsUpdateModal without quick-try action buttons', () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }))
    const updateSource = new ReinsUpdateSource({ fetchImpl: fetchMock, idlePollMs: 60_000 })
    try {
      updateSource.store.set({
        available: true,
        dialogOpen: true,
        checking: false,
        applying: false,
        status: {
          phase: 'ready',
          currentVersion: 'v1.2.1',
          targetVersion: 'v1.3.1',
          updatedAt: '2026-12-11T00:00:00.000Z',
          tasks: { busy: false, activeAgentCount: 0, queuedMessageCount: 0, activeJobCount: 0 },
          pendingReleases: [SAMPLE_RELEASES[0]!],
        },
      })

      const useReinsUpdate = <T,>(selector: (value: ReinsUpdateView) => T): T =>
        useSyncExternalStore(listener => updateSource.store.subscribe(listener), () => selector(updateSource.store.getSnapshot()))

      render(
        <ReinsUpdateModal
          {...globalProps}
          t={t}
          useReinsUpdate={useReinsUpdate}
          getLocale={() => 'zh'}
          close={() => { updateSource.closeDialog() }}
          refresh={() => updateSource.refresh()}
          apply={() => updateSource.applyUpdate()}
        />,
      )

      expect(document.querySelector('[data-reins-update-preview]')).not.toBeNull()
      expect(screen.getByText('本次更新内容预览')).toBeTruthy()
      expect(screen.getByText('新版亮点直达')).toBeTruthy()
      // Pre-update preview must NEVER render quick-try action buttons before restart.
      expect(screen.queryByRole('button', { name: '去配置模型' })).toBeNull()
    } finally {
      updateSource.dispose()
    }
  })
})
