/**
 * Shared types, SemVer comparator, strict forward-compatible parser, and What's New
 * decision logic for Reins in-app changelog and pre-update previews.
 * Pure TypeScript with zero Node.js or DOM dependencies so both Host and Client reuse it.
 */

/** Category badge attached to one release highlight. */
export type ReinsChangelogItemKind = 'feature' | 'improvement' | 'fix'

/** Bilingual human-facing copy; non-Chinese locales fall back to `en`. */
export interface ReinsChangelogLocalizedText {
  readonly zh: string
  readonly en: string
}

/**
 * Optional quick-try action executed when a user clicks a highlight button in
 * What's New or History mode. Unknown future kinds degrade safely to `{ kind: 'none' }`.
 */
export type ReinsChangelogAction =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'open-settings'
    readonly sectionId: string
    readonly label: ReinsChangelogLocalizedText
  }
  | {
    readonly kind: 'try-prompt'
    readonly prompt: string
    readonly label: ReinsChangelogLocalizedText
  }
  | {
    readonly kind: 'open-memory'
    readonly label: ReinsChangelogLocalizedText
  }
  | {
    readonly kind: 'open-usage'
    readonly label: ReinsChangelogLocalizedText
  }

/** One user-facing highlight inside a release entry. */
export interface ReinsChangelogHighlight {
  readonly id: string
  readonly kind: ReinsChangelogItemKind
  readonly title: ReinsChangelogLocalizedText
  readonly description: ReinsChangelogLocalizedText
  readonly action: ReinsChangelogAction
}

/** One Reins version entry in the changelog timeline. */
export interface ReinsChangelogRelease {
  readonly version: string
  readonly date: string
  readonly title: ReinsChangelogLocalizedText
  readonly summary: ReinsChangelogLocalizedText
  readonly highlights: readonly ReinsChangelogHighlight[]
}

/** Root JSON schema for `reins-changelog.json` and packaged slot `changelog.json`. */
export interface ReinsChangelogDocument {
  readonly schemaVersion: 1
  readonly releases: readonly ReinsChangelogRelease[]
}

/** Strict Reins version token pattern guarding both SemVer parsing and slot filesystem paths. */
export const REINS_VERSION_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u

const VALID_KINDS: ReadonlySet<string> = new Set<ReinsChangelogItemKind>(['feature', 'improvement', 'fix'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Check whether a string is a strictly valid Reins SemVer tag (`vX.Y.Z` or `vX.Y.Z-prerelease`).
 * @param version - Candidate version string.
 * @returns True when `version` matches {@link REINS_VERSION_PATTERN}.
 */
export function isValidReinsVersion(version: string): boolean {
  return REINS_VERSION_PATTERN.test(version)
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function parseSemver(version: string): ParsedSemver | undefined {
  const match = REINS_VERSION_PATTERN.exec(version.trim())
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined
  }
  const pre = match[4]
  return {
    major,
    minor,
    patch,
    prerelease: pre === undefined ? [] : pre.split('.'),
  }
}

/**
 * Compare two Reins SemVer version strings (`vX.Y.Z[-prerelease]`).
 * Stable releases sort higher than prereleases of the same numeric core.
 * @param a - Left version string.
 * @param b - Right version string.
 * @returns Negative when `a < b`, `0` when equal, positive when `a > b`.
 */
export function compareReinsVersions(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === undefined || right === undefined) {
    return a.localeCompare(b)
  }
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1

  const len = Math.max(leftPre.length, rightPre.length)
  for (let i = 0; i < len; i += 1) {
    const lSeg = leftPre[i]
    const rSeg = rightPre[i]
    if (lSeg === undefined) return -1
    if (rSeg === undefined) return 1
    if (lSeg === rSeg) continue
    const lNum = /^\d+$/.test(lSeg) ? Number(lSeg) : undefined
    const rNum = /^\d+$/.test(rSeg) ? Number(rSeg) : undefined
    if (lNum !== undefined && rNum !== undefined) return lNum - rNum
    if (lNum !== undefined) return -1
    if (rNum !== undefined) return 1
    return lSeg < rSeg ? -1 : 1
  }
  return 0
}

function parseLocalizedText(raw: unknown): ReinsChangelogLocalizedText | undefined {
  if (!isPlainRecord(raw)) return undefined
  const zh = typeof raw.zh === 'string' ? raw.zh.trim() : ''
  const en = typeof raw.en === 'string' ? raw.en.trim() : ''
  if (zh === '' || en === '') return undefined
  return { zh, en }
}

function parseAction(raw: unknown): ReinsChangelogAction {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string') return { kind: 'none' }
  switch (raw.kind) {
    case 'none':
      return { kind: 'none' }
    case 'open-settings': {
      const sectionId = typeof raw.sectionId === 'string' ? raw.sectionId.trim() : ''
      const label = parseLocalizedText(raw.label)
      if (sectionId === '' || label === undefined) return { kind: 'none' }
      return { kind: 'open-settings', sectionId, label }
    }
    case 'try-prompt': {
      const prompt = typeof raw.prompt === 'string' ? raw.prompt : ''
      const label = parseLocalizedText(raw.label)
      if (prompt.trim() === '' || label === undefined) return { kind: 'none' }
      return { kind: 'try-prompt', prompt, label }
    }
    case 'open-memory': {
      const label = parseLocalizedText(raw.label)
      if (label === undefined) return { kind: 'none' }
      return { kind: 'open-memory', label }
    }
    case 'open-usage': {
      const label = parseLocalizedText(raw.label)
      if (label === undefined) return { kind: 'none' }
      return { kind: 'open-usage', label }
    }
    default:
      // Forward compatibility: unknown action kinds from newer releases degrade safely.
      return { kind: 'none' }
  }
}

function parseHighlight(raw: unknown): ReinsChangelogHighlight | undefined {
  if (!isPlainRecord(raw)) return undefined
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  if (id === '' || !VALID_KINDS.has(kind)) return undefined
  const title = parseLocalizedText(raw.title)
  const description = parseLocalizedText(raw.description)
  if (title === undefined || description === undefined) return undefined
  return {
    id,
    kind: kind as ReinsChangelogItemKind,
    title,
    description,
    action: parseAction(raw.action),
  }
}

function parseRelease(raw: unknown): ReinsChangelogRelease | undefined {
  if (!isPlainRecord(raw)) return undefined
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  const date = typeof raw.date === 'string' ? raw.date.trim() : ''
  if (!isValidReinsVersion(version) || date === '') return undefined
  const title = parseLocalizedText(raw.title)
  const summary = parseLocalizedText(raw.summary)
  if (title === undefined || summary === undefined || !Array.isArray(raw.highlights)) return undefined
  const highlights: ReinsChangelogHighlight[] = []
  for (const item of raw.highlights) {
    const parsed = parseHighlight(item)
    if (parsed !== undefined) highlights.push(parsed)
  }
  if (highlights.length === 0) return undefined
  return { version, date, title, summary, highlights }
}

/**
 * Validate and normalize an untrusted changelog JSON object (from disk or HTTP response).
 * Unknown future highlight kinds are skipped safely and unknown action kinds degrade to `'none'`.
 * @param raw - Untrusted JSON value.
 * @returns Validated {@link ReinsChangelogDocument} sorted newest-first, or `undefined` when invalid.
 */
export function parseReinsChangelog(raw: unknown): ReinsChangelogDocument | undefined {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.releases)) {
    return undefined
  }
  const seenVersions = new Set<string>()
  const releases: ReinsChangelogRelease[] = []
  for (const entry of raw.releases) {
    const parsed = parseRelease(entry)
    if (parsed === undefined || seenVersions.has(parsed.version)) continue
    seenVersions.add(parsed.version)
    releases.push(parsed)
  }
  if (releases.length === 0) return undefined
  releases.sort((a, b) => compareReinsVersions(b.version, a.version))
  return { schemaVersion: 1, releases }
}

/**
 * Parse an untrusted array of release entries (such as `pendingReleases` over HTTP).
 * @param raw - Untrusted value.
 * @returns Validated release array sorted newest-first, or `undefined` when empty/invalid.
 */
export function parseReinsChangelogReleases(raw: unknown): readonly ReinsChangelogRelease[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const releases: ReinsChangelogRelease[] = []
  for (const item of raw) {
    const parsed = parseRelease(item)
    if (parsed === undefined || seen.has(parsed.version)) continue
    seen.add(parsed.version)
    releases.push(parsed)
  }
  if (releases.length === 0) return undefined
  releases.sort((a, b) => compareReinsVersions(b.version, a.version))
  return releases
}

/**
 * Filter releases strictly inside `(afterVersion, upToVersion]`, sorted newest-first.
 * Returns an empty array when either version is invalid or `afterVersion >= upToVersion`.
 * @param releases - Known releases list.
 * @param afterVersion - Exclusive lower bound (e.g. currently installed or last-seen version).
 * @param upToVersion - Inclusive upper bound (e.g. target or newly booted version).
 * @returns Matching releases sorted newest-first.
 */
export function filterReleasesBetween(
  releases: readonly ReinsChangelogRelease[],
  afterVersion: string,
  upToVersion: string,
): readonly ReinsChangelogRelease[] {
  if (!isValidReinsVersion(afterVersion) || !isValidReinsVersion(upToVersion)) return []
  if (compareReinsVersions(afterVersion, upToVersion) >= 0) return []
  return releases
    .filter(
      item => compareReinsVersions(item.version, afterVersion) > 0
        && compareReinsVersions(item.version, upToVersion) <= 0,
    )
    .toSorted((a, b) => compareReinsVersions(b.version, a.version))
}

/** Inputs to {@link resolveWhatsNewReleases}. */
export interface WhatsNewDecisionInput {
  /** Bundled changelog releases sorted newest-first. */
  readonly releases: readonly ReinsChangelogRelease[]
  /** Active running Reins version (e.g. `v1.3.1`). */
  readonly currentVersion: string
  /** Last seen version persisted in `localStorage`, if any. */
  readonly lastSeenVersion: string | undefined
  /** True while the first-run empty-Hero onboarding flow is active. */
  readonly onboardingActive: boolean
  /** True when the user already has at least one non-blank historical session. */
  readonly hasExistingSessions: boolean
  /** True when Settings panel or Update modal is already open. */
  readonly modalBusy: boolean
}

/** Outcome returned by {@link resolveWhatsNewReleases}. */
export interface WhatsNewDecision {
  /** Unread releases to display in the automatic What's New modal (empty = do not pop up). */
  readonly releases: readonly ReinsChangelogRelease[]
  /** When set, silently persist this version as seen without showing a modal (fresh install). */
  readonly silentMarkVersion?: string
}

/**
 * Decide whether to auto-open What's New, silently initialize watermark on fresh install,
 * or defer while onboarding / another modal owns focus.
 * @param input - Current version, persisted watermark, and shell state.
 * @returns Releases to display (or silent watermark to persist).
 */
export function resolveWhatsNewReleases(input: WhatsNewDecisionInput): WhatsNewDecision {
  const { releases, currentVersion, lastSeenVersion, onboardingActive, hasExistingSessions, modalBusy } = input
  if (!isValidReinsVersion(currentVersion) || releases.length === 0) {
    return { releases: [] }
  }
  if (onboardingActive) {
    return lastSeenVersion === undefined && !hasExistingSessions
      ? { releases: [], silentMarkVersion: currentVersion }
      : { releases: [] }
  }
  if (modalBusy) {
    return { releases: [] }
  }

  if (lastSeenVersion === undefined) {
    if (!hasExistingSessions) {
      return { releases: [], silentMarkVersion: currentVersion }
    }
    const exact = releases.find(item => compareReinsVersions(item.version, currentVersion) === 0)
    return exact === undefined ? { releases: [] } : { releases: [exact] }
  }

  if (!isValidReinsVersion(lastSeenVersion)) {
    return { releases: [], silentMarkVersion: currentVersion }
  }

  if (compareReinsVersions(currentVersion, lastSeenVersion) <= 0) {
    return { releases: [] }
  }

  return {
    releases: filterReleasesBetween(releases, lastSeenVersion, currentVersion),
  }
}

/**
 * Pick localized display text from a bilingual changelog field (`zh` for Chinese locales, else `en`).
 * @param text - Bilingual text pair.
 * @param locale - Active UI locale tag (e.g. `'zh'`, `'zh-CN'`, `'en'`).
 * @returns Localized string.
 */
export function pickChangelogText(text: ReinsChangelogLocalizedText, locale: string): string {
  return locale.toLowerCase().startsWith('zh') ? text.zh : text.en
}
