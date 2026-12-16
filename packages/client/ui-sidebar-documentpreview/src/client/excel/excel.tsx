/** Read-only spreadsheet surface backed by browser-parsed workbook data with interactive data exploration. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Workbook } from '@fortune-sheet/react'
import { Button, IconWarningTriangleOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import fortuneCss from '@fortune-sheet/react/dist/index.css?inline'
import { hostFileOf } from '../rpc.ts'
import { computeColumnStats, extractSheetColumns, transformSheetForAnalysis } from './analytics.ts'
import type { ExcelFormat } from './format.ts'
import type { ExcelPreview } from './model.ts'
import type { LoadedExcelBodyProps } from './LazyExcelBody.tsx'
import { parseExcel } from './parse.ts'
import css from './ExcelBody.module.css'

type State = { data: Uint8Array<ArrayBuffer>; format: ExcelFormat } & ({ value: ExcelPreview } | { error: string })
const scopedStyles = `@scope ([data-excel-preview]) { ${fortuneCss} }`
const NUMBER_FMT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 })

/**
 * Display stored spreadsheet values and formats without editing or recalculation,
 * plus interactive filtering, column sorting, summary stats, and one-click sheet annotation.
 * @param props - Complete workbook bytes, limits, and locale.
 * @returns An isolated spreadsheet surface with cancellable loading.
 */
export function ExcelBody({ content, format, limits, resourceAddress, sessionId, t, loading }: LoadedExcelBodyProps): ReactNode {
  const data = content.kind === 'bytes' ? content.data : undefined
  const [state, setState] = useState<State>()
  const [attempt, setAttempt] = useState(0)
  const [activeSheetIdx, setActiveSheetIdx] = useState(0)
  const [filterQuery, setFilterQuery] = useState('')
  const [selectedCol, setSelectedCol] = useState<number | null>(null)
  const [sortColumn, setSortColumn] = useState<number | null>(null)
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc')
  const workbookRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (data === undefined) return
    const controller = new AbortController()
    setState(undefined)
    setActiveSheetIdx(0)
    setFilterQuery('')
    setSelectedCol(null)
    setSortColumn(null)
    void parseExcel(data, format, limits, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setState({ data, format, value }) },
      (error: unknown) => { if (!controller.signal.aborted) setState({ data, format, error: error instanceof Error ? error.message : 'invalid' }) },
    )
    return () => { controller.abort() }
  }, [data, format, limits, attempt])
  useEffect(() => {
    const element = workbookRef.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    // FortuneSheet measures its canvas on window resize, but pane resizing does not emit that event.
    const observer = new ResizeObserver(() => { window.dispatchEvent(new Event('resize')) })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [state])
  const parsedValue = state !== undefined && state.data === data && state.format === format && 'value' in state
    ? state.value
    : undefined
  const safeSheetIdx = parsedValue !== undefined && activeSheetIdx < parsedValue.sheets.length ? activeSheetIdx : 0
  const rawActiveSheet = parsedValue?.sheets[safeSheetIdx]
  const columns = useMemo(() => (rawActiveSheet === undefined ? [] : extractSheetColumns(rawActiveSheet)), [rawActiveSheet])
  const displaySheets = useMemo(() => {
    if (parsedValue === undefined) return []
    if (filterQuery.trim() === '' && sortColumn === null) return parsedValue.sheets
    return parsedValue.sheets.map((sheet, idx) =>
      idx === safeSheetIdx
        ? transformSheetForAnalysis(sheet, { filterQuery, sortColumn, sortDirection })
        : sheet,
    )
  }, [parsedValue, safeSheetIdx, filterQuery, sortColumn, sortDirection])
  const activeDisplaySheet = displaySheets[safeSheetIdx]
  const columnStats = useMemo(() => {
    if (activeDisplaySheet === undefined || selectedCol === null) return undefined
    return computeColumnStats(activeDisplaySheet, selectedCol)
  }, [activeDisplaySheet, selectedCol])
  const retry = useCallback(() => { setAttempt(value => value + 1) }, [])
  const filePath = hostFileOf(resourceAddress).path
  const activeSheetName = rawActiveSheet?.name ?? 'Sheet1'
  const selectedDescriptor = selectedCol === null ? undefined : columns.find(col => col.index === selectedCol)
  const triggerSheetAnnotation = useCallback((): void => {
    const range = selectedDescriptor === undefined ? undefined : `${selectedDescriptor.letter}:${selectedDescriptor.letter}`
    window.dispatchEvent(new CustomEvent('reins:add-annotation', {
      detail: {
        sessionId,
        targetPath: filePath,
        anchor: {
          kind: 'sheet',
          sheet: activeSheetName,
          ...(range === undefined ? {} : { range }),
        },
      },
    }))
  }, [activeSheetName, filePath, selectedDescriptor, sessionId])
  const toggleSortColumn = useCallback((): void => {
    if (selectedCol === null) return
    if (sortColumn !== selectedCol) {
      setSortColumn(selectedCol)
      setSortDirection('asc')
    } else if (sortDirection === 'asc') {
      setSortDirection('desc')
    } else {
      setSortColumn(null)
    }
  }, [selectedCol, sortColumn, sortDirection])
  const resetAnalysis = useCallback((): void => {
    setFilterQuery('')
    setSortColumn(null)
  }, [])
  if (data === undefined) return <p className={css.status} role="alert">{t('invalid')}</p>
  if (state?.data !== data || state.format !== format) return loading
  if ('error' in state) return <div className={css.status} role="alert">
    <span>{t(state.error === 'tooLarge' || state.error === 'timeout' || state.error === 'encoding' ? state.error : 'invalid')}</span>
    <Button size="sm" onClick={retry}>{t('retry')}</Button>
  </div>

  const hasFormulas = state.value.sheets.some(sheet => sheet.celldata?.some(cell => cell.v?.f !== undefined))
  const analysisActive = filterQuery.trim() !== '' || sortColumn !== null

  return <section className={css.body} data-excel-preview aria-label={t('title')}>
    <style>{scopedStyles}</style>
    {state.value.unsupportedFeatures.length > 0 && <div className={css.notice} role="note" data-excel-unsupported-notice>
      <IconWarningTriangleOutlineRegular size={16} />
      <span>{t('unsupportedNotice', { features: state.value.unsupportedFeatures.map(feature => t(feature)).join(t('featureSeparator')) })}</span>
    </div>}
    {columns.length > 0 && (
      <div className={css.analysisBar} data-excel-analysis-bar="">
        {state.value.sheets.length > 1 && (
          <select
            className={css.analysisSelect}
            aria-label={t('analysis.sheet')}
            value={safeSheetIdx}
            onChange={(e) => {
              setActiveSheetIdx(Number(e.target.value))
              setSelectedCol(null)
              setSortColumn(null)
            }}
          >
            {state.value.sheets.map((sheet, idx) => (
              <option key={sheet.id ?? idx} value={idx}>{sheet.name}</option>
            ))}
          </select>
        )}
        <input
          type="search"
          className={css.analysisInput}
          placeholder={t('analysis.filterPlaceholder')}
          aria-label={t('analysis.filterPlaceholder')}
          value={filterQuery}
          onChange={(e) => { setFilterQuery(e.target.value) }}
        />
        <select
          className={css.analysisSelect}
          aria-label={t('analysis.column')}
          value={selectedCol === null ? '' : String(selectedCol)}
          onChange={(e) => {
            const val = e.target.value
            setSelectedCol(val === '' ? null : Number(val))
          }}
        >
          <option value="">{t('analysis.columnPlaceholder')}</option>
          {columns.map(col => (
            <option key={col.index} value={col.index}>{`${col.letter} · ${col.header}`}</option>
          ))}
        </select>
        {selectedCol !== null && (
          <Button
            size="sm"
            variant={sortColumn === selectedCol ? 'primary' : 'outline'}
            onClick={toggleSortColumn}
          >
            {sortColumn === selectedCol
              ? (sortDirection === 'asc' ? t('analysis.sortAsc') : t('analysis.sortDesc'))
              : t('analysis.sort')}
          </Button>
        )}
        {analysisActive && (
          <Button
            size="sm"
            variant="ghost"
            onClick={resetAnalysis}
          >
            {t('analysis.reset')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={triggerSheetAnnotation}>
          {t('analysis.annotate')}
        </Button>
      </div>
    )}
    {columnStats !== undefined && selectedDescriptor !== undefined && (
      <div className={css.statsStrip} data-excel-stats-strip="">
        <span className={css.statTag}>{`${selectedDescriptor.letter} (${selectedDescriptor.header})`}</span>
        <span>{t('analysis.statRows', { count: String(columnStats.totalRows) })}</span>
        <span>{t('analysis.statNonEmpty', { count: String(columnStats.nonEmptyCount) })}</span>
        {columnStats.numericCount > 0 && columnStats.sum !== undefined && columnStats.mean !== undefined
          && columnStats.min !== undefined && columnStats.max !== undefined && (
          <>
            <span>{t('analysis.statSum', { value: NUMBER_FMT.format(columnStats.sum) })}</span>
            <span>{t('analysis.statMean', { value: NUMBER_FMT.format(columnStats.mean) })}</span>
            <span>{t('analysis.statRange', {
              min: NUMBER_FMT.format(columnStats.min),
              max: NUMBER_FMT.format(columnStats.max),
            })}</span>
          </>
        )}
      </div>
    )}
    <div ref={workbookRef} className={`${css.workbook} ${hasFormulas ? css.withFormulaWarning : ''}`}>
      {hasFormulas && <Tooltip portal openOnClick label={t('formulaWarning')} side="bottom" delayMs={500}>
        <button type="button" className={css.formulaWarning} aria-label={t('formulaWarning')} data-excel-formula-warning>
          <IconWarningTriangleOutlineRegular size={14} />
        </button>
      </Tooltip>}
      <Workbook key={`${attempt}:${t('language')}:${filterQuery}:${String(sortColumn)}:${sortDirection}:${String(safeSheetIdx)}`} data={displaySheets} lang={t('language')}
        allowEdit={false} showToolbar={false} showFormulaBar showSheetTabs forceCalculation={false}
        cellContextMenu={['copy']} headerContextMenu={[]} sheetTabContextMenu={[]} filterContextMenu={[]} />
    </div>
  </section>
}
