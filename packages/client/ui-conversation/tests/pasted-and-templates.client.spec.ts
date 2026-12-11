// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  composePastedSnippetsText,
  createPastedTextSnippet,
  formatSnippetBytes,
  shouldCollapsePastedText,
} from '../src/client/input/pasted-snippets.ts'
import {
  DEFAULT_PROMPT_TEMPLATES,
  PROMPT_TEMPLATES_STORAGE_KEY,
  deletePromptTemplate,
  duplicatePromptTemplate,
  exportPromptTemplatesJson,
  extractTemplateVariables,
  importPromptTemplatesJson,
  listTemplateCategories,
  loadPromptTemplates,
  renderTemplateBody,
  restoreDefaultPromptTemplates,
  savePromptTemplates,
  sortPromptTemplates,
  togglePromptTemplatePin,
  upsertPromptTemplate,
} from '../src/client/input/prompt-templates.ts'

afterEach(() => {
  window.localStorage.removeItem(PROMPT_TEMPLATES_STORAGE_KEY)
})

describe('pasted text snippets', () => {
  it('folds text crossing line or character thresholds and composes cleanly on submit', () => {
    expect(shouldCollapsePastedText('short note')).toBe(false)
    expect(shouldCollapsePastedText('a\n'.repeat(12))).toBe(true)
    expect(shouldCollapsePastedText('x'.repeat(1200))).toBe(true)

    const snippet = createPastedTextSnippet('SELECT * FROM sales\r\nWHERE dt >= 20260101', 'paste-1')
    expect(snippet.lines).toBe(2)
    expect(formatSnippetBytes(512)).toBe('512 B')
    expect(formatSnippetBytes(2048)).toBe('2.0 KB')
    expect(composePastedSnippetsText([snippet], '请分析异常门店')).toBe(
      'SELECT * FROM sales\nWHERE dt >= 20260101\n\n请分析异常门店',
    )
  })
})

describe('prompt templates store', () => {
  it('extracts unique variables, renders substitutions, and persists CRUD updates', () => {
    expect(extractTemplateVariables('分析 {{指标}} 在 {{区域}} 的 {{指标}} 波动')).toEqual(['指标', '区域'])
    expect(renderTemplateBody('分析 {{指标}} 在 {{区域}}', { 指标: '营收', 区域: '' })).toBe('分析 营收 在 {{区域}}')

    const initial = loadPromptTemplates()
    expect(initial.length).toBe(DEFAULT_PROMPT_TEMPLATES.length)

    const added = upsertPromptTemplate(initial, {
      id: 'custom-1',
      title: '经营周报',
      category: '数据分析',
      body: '整理 {{周次}} 经营周报',
    })
    savePromptTemplates(added)
    expect(loadPromptTemplates()[0]?.id).toBe('custom-1')

    const afterDelete = deletePromptTemplate(added, 'custom-1')
    expect(afterDelete.some(item => item.id === 'custom-1')).toBe(false)
  })

  it('supports pinning, category discovery, duplication, JSON export/import, and restoring defaults', () => {
    const initial = loadPromptTemplates()
    expect(listTemplateCategories(initial)).toContain('数据分析')

    const pinned = togglePromptTemplatePin(initial, 'builtin-ppt-outline')
    expect(sortPromptTemplates(pinned)[0]?.id).toBe('builtin-ppt-outline')

    const dup = duplicatePromptTemplate(pinned, 'builtin-data-exploration', '副本', 'copy-1')
    expect(dup.created?.title).toContain('副本')
    expect(dup.templates[0]?.id).toBe('copy-1')

    const exported = exportPromptTemplatesJson([dup.templates[0]!])
    const imported = importPromptTemplatesJson(exported, initial)
    expect(imported.ok).toBe(true)
    if (imported.ok) {
      expect(imported.importedCount).toBe(1)
      expect(imported.templates.some(item => item.id === 'copy-1')).toBe(true)
      const reduced = deletePromptTemplate(imported.templates, 'builtin-ppt-outline')
      const restored = restoreDefaultPromptTemplates(reduced)
      expect(restored.some(item => item.id === 'builtin-ppt-outline')).toBe(true)
      expect(restored.some(item => item.id === 'copy-1')).toBe(true)
    }
    expect(importPromptTemplatesJson('not-json', initial)).toEqual({ ok: false })
  })
})
