/** Pure data integrity, SemVer ordering, range filtering, and What's New policy tests for Reins changelog. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  compareReinsVersions,
  filterReleasesBetween,
  isValidReinsVersion,
  parseReinsChangelog,
  resolveWhatsNewReleases,
} from '../src/changelog.ts'

const RAW_JSON_PATH = fileURLToPath(new URL('../src/reins-changelog.json', import.meta.url))

describe('Reins bundled changelog data and pure helpers (v1.3.1)', () => {
  it('ships a valid, strictly descending bilingual src/reins-changelog.json covering v1.0.11 through v1.3.1', () => {
    const raw = JSON.parse(readFileSync(RAW_JSON_PATH, 'utf8')) as {
      readonly schemaVersion: number
      readonly releases: ReadonlyArray<{ readonly version: string }>
    }
    expect(raw.schemaVersion).toBe(1)
    expect(Array.isArray(raw.releases)).toBe(true)

    // Verify source file itself is strictly descending and unique.
    const rawVersions = raw.releases.map(item => item.version)
    expect(new Set(rawVersions).size).toBe(rawVersions.length)
    for (let i = 1; i < rawVersions.length; i += 1) {
      const prev = rawVersions[i - 1]
      const curr = rawVersions[i]
      expect(prev !== undefined && curr !== undefined && compareReinsVersions(prev, curr) > 0).toBe(true)
    }

    const parsed = parseReinsChangelog(raw)
    expect(parsed).toBeDefined()
    expect(parsed?.releases.length).toBe(raw.releases.length)
    expect(parsed?.releases.map(r => r.version)).toEqual(expect.arrayContaining(['v1.3.1', 'v1.3.0', 'v1.2.1', 'v1.2.0', 'v1.1.0', 'v1.0.11']))
    for (const release of parsed?.releases ?? []) {
      expect(isValidReinsVersion(release.version)).toBe(true)
      expect(release.title.zh.length).toBeGreaterThan(0)
      expect(release.title.en.length).toBeGreaterThan(0)
      expect(release.summary.zh.length).toBeGreaterThan(0)
      expect(release.summary.en.length).toBeGreaterThan(0)
      expect(release.highlights.length).toBeGreaterThan(0)
    }
  })

  it('compares SemVer versions including prereleases and filters (after, upTo] ranges accurately', () => {
    expect(compareReinsVersions('v1.3.1', 'v1.3.0')).toBeGreaterThan(0)
    expect(compareReinsVersions('v1.10.0', 'v1.2.9')).toBeGreaterThan(0)
    expect(compareReinsVersions('v1.3.0', 'v1.3.0-beta.1')).toBeGreaterThan(0)
    expect(compareReinsVersions('v1.3.0-beta.2', 'v1.3.0-beta.1')).toBeGreaterThan(0)

    const parsed = parseReinsChangelog(JSON.parse(readFileSync(RAW_JSON_PATH, 'utf8')))
    const releases = parsed?.releases ?? []

    // Multi-version jump: v1.1.0 -> v1.3.1 includes v1.3.1, v1.3.0, v1.2.1, v1.2.0 (excludes v1.1.0).
    expect(filterReleasesBetween(releases, 'v1.1.0', 'v1.3.1').map(r => r.version)).toEqual([
      'v1.3.1',
      'v1.3.0',
      'v1.2.1',
      'v1.2.0',
    ])

    // Single patch jump: v1.3.0 -> v1.3.1.
    expect(filterReleasesBetween(releases, 'v1.3.0', 'v1.3.1').map(r => r.version)).toEqual(['v1.3.1'])

    // Equal or downgrade returns empty.
    expect(filterReleasesBetween(releases, 'v1.3.1', 'v1.3.1')).toEqual([])
    expect(filterReleasesBetween(releases, 'v1.3.1', 'v1.2.0')).toEqual([])
    expect(filterReleasesBetween(releases, '../bad', 'v1.3.1')).toEqual([])
  })

  it('degrades gracefully on future action kinds and unknown highlight categories', () => {
    const parsed = parseReinsChangelog({
      schemaVersion: 1,
      releases: [
        {
          version: 'v2.0.0',
          date: '2027-01-01',
          title: { zh: '未来版本', en: 'Future release' },
          summary: { zh: '前向兼容测试', en: 'Forward compatibility test' },
          highlights: [
            {
              id: 'future-kind-skipped',
              kind: 'experimental-future-badge',
              title: { zh: '跳过', en: 'Skip' },
              description: { zh: '未知分类跳过', en: 'Unknown kind skipped' },
              action: { kind: 'none' },
            },
            {
              id: 'future-action-degraded',
              kind: 'feature',
              title: { zh: '保留条目', en: 'Kept item' },
              description: { zh: '未知动作降级为 none', en: 'Unknown action degrades to none' },
              action: { kind: 'open-voice-studio', label: { zh: '打开', en: 'Open' } },
            },
          ],
        },
      ],
    })
    expect(parsed?.releases).toHaveLength(1)
    expect(parsed?.releases[0]?.highlights).toEqual([
      expect.objectContaining({
        id: 'future-action-degraded',
        action: { kind: 'none' },
      }),
    ])
    expect(parseReinsChangelog({ schemaVersion: 2, releases: [] })).toBeUndefined()
  })

  it('applies anti-distraction What\'s New rules for fresh installs, upgrades, and busy modals', () => {
    const parsed = parseReinsChangelog(JSON.parse(readFileSync(RAW_JSON_PATH, 'utf8')))
    const releases = parsed?.releases ?? []

    // 1. Brand-new user in onboarding -> never pops up, silently marks currentVersion as seen.
    expect(resolveWhatsNewReleases({
      releases,
      currentVersion: 'v1.3.1',
      lastSeenVersion: undefined,
      onboardingActive: true,
      hasExistingSessions: false,
      modalBusy: false,
    })).toEqual({ releases: [], silentMarkVersion: 'v1.3.1' })

    // 2. Existing user upgrading for the first time onto changelog-enabled build -> shows currentVersion once.
    const firstUpgrade = resolveWhatsNewReleases({
      releases,
      currentVersion: 'v1.3.1',
      lastSeenVersion: undefined,
      onboardingActive: false,
      hasExistingSessions: true,
      modalBusy: false,
    })
    expect(firstUpgrade.releases.map(r => r.version)).toEqual(['v1.3.1'])

    // 3. Multi-version jump (v1.2.0 -> v1.3.1) -> shows all unread releases merged newest-first.
    const jumped = resolveWhatsNewReleases({
      releases,
      currentVersion: 'v1.3.1',
      lastSeenVersion: 'v1.2.0',
      onboardingActive: false,
      hasExistingSessions: true,
      modalBusy: false,
    })
    expect(jumped.releases.map(r => r.version)).toEqual(['v1.3.1', 'v1.3.0', 'v1.2.1'])

    // 4. Busy modal (Settings or Update dialog open) -> defers cleanly.
    expect(resolveWhatsNewReleases({
      releases,
      currentVersion: 'v1.3.1',
      lastSeenVersion: 'v1.2.0',
      onboardingActive: false,
      hasExistingSessions: true,
      modalBusy: true,
    })).toEqual({ releases: [] })

    // 5. Already seen -> stays silent.
    expect(resolveWhatsNewReleases({
      releases,
      currentVersion: 'v1.3.1',
      lastSeenVersion: 'v1.3.1',
      onboardingActive: false,
      hasExistingSessions: true,
      modalBusy: false,
    })).toEqual({ releases: [] })
  })
})
