/**
 * Browser-local prompt template favorites with `{{variable}}` placeholder
 * extraction, pinning, duplication, JSON backup/import, and curated starter
 * templates for hybrid analysis, PPT, and solution-design work.
 */

/** LocalStorage key storing user-saved prompt templates. */
export const PROMPT_TEMPLATES_STORAGE_KEY = 'reins.promptTemplates.v1'

/** One reusable prompt template entry. */
export interface PromptTemplate {
  readonly id: string
  readonly title: string
  readonly category: string
  readonly body: string
  readonly pinned?: boolean
}

/** Curated starter templates tailored for data exploration, PPT authoring, and solution design. */
export const DEFAULT_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  {
    id: 'builtin-data-exploration',
    title: '数据探查与口径核对',
    category: '数据分析',
    body: '请先对 {{数据文件或表名}} 做一轮快速探查：\n1. 核对字段结构、时间范围、缺失值与异常值；\n2. 按 {{核心维度}} 汇总 {{核心指标}}，给出同比/环比变化与 Top 异常项；\n3. 结论优先给出 3 条可执行洞察，再附计算口径与可复现脚本。',
  },
  {
    id: 'builtin-ppt-outline',
    title: 'PPT 逐页大纲生成',
    category: 'PPT 编写',
    body: '请围绕主题「{{汇报主题}}」，面向听众「{{目标听众}}」，设计一份约 {{页数}} 页的 PPT 逐页大纲：\n- 每页包含：页标题（结论式）、核心论点（≤3 条）、建议图表/视觉布局；\n- 先确认整体叙事主线，再展开逐页内容。',
  },
  {
    id: 'builtin-solution-review',
    title: '方案评审与风险拆解',
    category: '方案设计',
    body: '请作为资深架构与业务评审人，审阅以下方案「{{方案名称}}」：\n1. 核心目标与关键假设是否闭环；\n2. 指出前 3 个最高风险点及对应缓解措施；\n3. 给出最小可行落地阶段（MVP）与验收标准。',
  },
  {
    id: 'builtin-meeting-distill',
    title: '长文/纪要结构化提炼',
    category: '通用提炼',
    body: '请将以下材料提炼为结构化摘要：\n- 核心结论（3 点以内）\n- 待决事项与分歧点\n- 行动清单（负责人 / 事项 / 截止时间）',
  },
]

const VARIABLE_RE = /\{\{\s*([^{}]+?)\s*\}\}/gu

function isValidTemplate(item: unknown): item is PromptTemplate {
  if (typeof item !== 'object' || item === null) return false
  const candidate = item as Partial<PromptTemplate>
  return typeof candidate.id === 'string' && candidate.id.trim() !== ''
    && typeof candidate.title === 'string' && candidate.title.trim() !== ''
    && typeof candidate.category === 'string'
    && typeof candidate.body === 'string'
    && (candidate.pinned === undefined || typeof candidate.pinned === 'boolean')
}

function normalizeTemplate(item: PromptTemplate): PromptTemplate {
  return {
    id: item.id,
    title: item.title,
    category: item.category,
    body: item.body,
    ...(item.pinned === true ? { pinned: true } : {}),
  }
}

/**
 * Extract unique `{{variable}}` placeholder names in order of first appearance.
 * @param body - template text containing zero or more `{{name}}` markers.
 * @returns deduplicated placeholder names.
 */
export function extractTemplateVariables(body: string): string[] {
  const vars: string[] = []
  const seen = new Set<string>()
  for (const match of body.matchAll(VARIABLE_RE)) {
    const name = match[1]?.trim()
    if (name === undefined || name === '' || seen.has(name)) continue
    seen.add(name)
    vars.push(name)
  }
  return vars
}

/**
 * Substitute `{{variable}}` placeholders with caller-provided values; blank values keep the placeholder.
 * @param body - raw template text.
 * @param values - map of placeholder name to replacement text.
 * @returns rendered prompt string.
 */
export function renderTemplateBody(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(VARIABLE_RE, (full, rawName: string) => {
    const name = rawName.trim()
    const replacement = values[name]
    return replacement !== undefined && replacement.trim() !== '' ? replacement : full
  })
}

/**
 * Order templates with pinned favorites first while preserving relative order within each group.
 * @param templates - unordered template array.
 * @returns sorted copy with pinned templates ahead of unpinned entries.
 */
export function sortPromptTemplates(templates: readonly PromptTemplate[]): PromptTemplate[] {
  const pinned: PromptTemplate[] = []
  const regular: PromptTemplate[] = []
  for (const item of templates) {
    if (item.pinned === true) pinned.push(item)
    else regular.push(item)
  }
  return [...pinned, ...regular]
}

/**
 * List unique non-empty categories in first-appearance order.
 * @param templates - template collection to inspect.
 * @returns unique category names.
 */
export function listTemplateCategories(templates: readonly PromptTemplate[]): string[] {
  const seen = new Set<string>()
  const categories: string[] = []
  for (const item of templates) {
    const name = item.category.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    categories.push(name)
  }
  return categories
}

/**
 * Load saved prompt templates from storage, seeding defaults when unset or malformed.
 * @param storage - optional Storage instance (defaults to `window.localStorage`).
 * @returns validated template array.
 */
export function loadPromptTemplates(storage?: Pick<Storage, 'getItem'>): PromptTemplate[] {
  const store = storage ?? (typeof window === 'undefined' ? undefined : (() => {
    try {
      return window.localStorage
    } catch (error) {
      // Sandboxed origin without localStorage uses built-in starter templates.
      void error
      return undefined
    }
  })())
  if (store === undefined) return [...DEFAULT_PROMPT_TEMPLATES]
  try {
    const raw = store.getItem(PROMPT_TEMPLATES_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return [...DEFAULT_PROMPT_TEMPLATES]
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return [...DEFAULT_PROMPT_TEMPLATES]
    const valid = parsed.filter(isValidTemplate).map(normalizeTemplate)
    return valid.length > 0 ? valid : [...DEFAULT_PROMPT_TEMPLATES]
  } catch (error) {
    // Malformed localStorage JSON falls back to built-in templates.
    void error
    return [...DEFAULT_PROMPT_TEMPLATES]
  }
}

/**
 * Persist prompt templates to storage.
 * @param templates - complete template list to store.
 * @param storage - optional Storage instance.
 */
export function savePromptTemplates(
  templates: readonly PromptTemplate[],
  storage?: Pick<Storage, 'setItem'>,
): void {
  const store = storage ?? (typeof window === 'undefined' ? undefined : (() => {
    try {
      return window.localStorage
    } catch (error) {
      // Sandboxed storage errors keep templates in memory for the session.
      void error
      return undefined
    }
  })())
  if (store === undefined) return
  try {
    store.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(templates))
  } catch (error) {
    // Quota failures do not interrupt prompt insertion.
    void error
  }
}

/**
 * Insert or update a template by id and return the updated list.
 * @param templates - current template list.
 * @param template - new or edited template entry.
 * @returns new template array.
 */
export function upsertPromptTemplate(
  templates: readonly PromptTemplate[],
  template: PromptTemplate,
): PromptTemplate[] {
  const normalized = normalizeTemplate(template)
  const index = templates.findIndex(item => item.id === normalized.id)
  if (index === -1) return [normalized, ...templates]
  return templates.map((item, i) => (i === index ? normalized : item))
}

/**
 * Remove a template by id and return the updated list.
 * @param templates - current template list.
 * @param id - template identifier to delete.
 * @returns filtered template array.
 */
export function deletePromptTemplate(
  templates: readonly PromptTemplate[],
  id: string,
): PromptTemplate[] {
  return templates.filter(item => item.id !== id)
}

/**
 * Toggle the pinned favorite flag on one template.
 * @param templates - current template list.
 * @param id - template identifier to pin or unpin.
 * @returns updated template array.
 */
export function togglePromptTemplatePin(
  templates: readonly PromptTemplate[],
  id: string,
): PromptTemplate[] {
  return templates.map((item) => {
    if (item.id !== id) return item
    return normalizeTemplate({ ...item, pinned: item.pinned !== true })
  })
}

/**
 * Duplicate an existing template with a new id and suffix so users can adapt built-ins freely.
 * @param templates - current template list.
 * @param id - source template identifier.
 * @param copySuffix - localized suffix appended to the duplicated title.
 * @param newId - unique identifier for the duplicated template.
 * @returns tuple of updated template list and created copy (or undefined if source not found).
 */
export function duplicatePromptTemplate(
  templates: readonly PromptTemplate[],
  id: string,
  copySuffix: string,
  newId: string,
): { readonly templates: PromptTemplate[]; readonly created?: PromptTemplate } {
  const source = templates.find(item => item.id === id)
  if (source === undefined) return { templates: [...templates] }
  const created: PromptTemplate = {
    id: newId,
    title: `${source.title} (${copySuffix})`,
    category: source.category,
    body: source.body,
  }
  return { templates: [created, ...templates], created }
}

/**
 * Restore all built-in starter templates while preserving every custom user template.
 * @param templates - current template list.
 * @returns merged template list with defaults restored.
 */
export function restoreDefaultPromptTemplates(templates: readonly PromptTemplate[]): PromptTemplate[] {
  const defaultIds = new Set(DEFAULT_PROMPT_TEMPLATES.map(item => item.id))
  const customOnly = templates.filter(item => !defaultIds.has(item.id))
  return [...customOnly, ...DEFAULT_PROMPT_TEMPLATES]
}

/**
 * Serialize prompt templates into formatted JSON suitable for backup or sharing.
 * @param templates - template collection to export.
 * @returns formatted JSON text.
 */
export function exportPromptTemplatesJson(templates: readonly PromptTemplate[]): string {
  return `${JSON.stringify(templates.map(normalizeTemplate), null, 2)}\n`
}

/**
 * Parse and validate imported template JSON, merging into the existing collection by id.
 * @param raw - raw JSON string from user file or clipboard.
 * @param existing - current template collection to merge with.
 * @returns merged templates and imported count, or `{ ok: false }` when invalid.
 */
export function importPromptTemplatesJson(
  raw: string,
  existing: readonly PromptTemplate[],
): { readonly ok: true; readonly templates: PromptTemplate[]; readonly importedCount: number } | { readonly ok: false } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // Invalid JSON input is rejected cleanly by the caller's inline notice.
    void error
    return { ok: false }
  }
  if (!Array.isArray(parsed)) return { ok: false }
  const incoming = parsed.filter(isValidTemplate).map(normalizeTemplate)
  if (incoming.length === 0) return { ok: false }
  let merged = [...existing]
  for (const item of incoming) {
    merged = upsertPromptTemplate(merged, item)
  }
  return { ok: true, templates: merged, importedCount: incoming.length }
}
