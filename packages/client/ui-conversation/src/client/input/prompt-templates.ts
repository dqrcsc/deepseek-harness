/**
 * Browser-local prompt template favorites with `{{variable}}` placeholder
 * extraction and curated starter templates for hybrid analysis, PPT, and design work.
 */

/** LocalStorage key storing user-saved prompt templates. */
export const PROMPT_TEMPLATES_STORAGE_KEY = 'reins.promptTemplates.v1'

/** One reusable prompt template entry. */
export interface PromptTemplate {
  readonly id: string
  readonly title: string
  readonly category: string
  readonly body: string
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
    const valid = parsed.filter((item): item is PromptTemplate => (
      typeof item === 'object' && item !== null
      && typeof (item as Partial<PromptTemplate>).id === 'string'
      && typeof (item as Partial<PromptTemplate>).title === 'string'
      && typeof (item as Partial<PromptTemplate>).category === 'string'
      && typeof (item as Partial<PromptTemplate>).body === 'string'
    ))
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
  const index = templates.findIndex(item => item.id === template.id)
  if (index === -1) return [template, ...templates]
  return templates.map((item, i) => (i === index ? template : item))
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
