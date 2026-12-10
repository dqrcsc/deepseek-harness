/**
 * Pure spreadsheet data-exploration helpers for FortuneSheet workbooks:
 * column metadata extraction, keyword row filtering, numeric-aware column sorting,
 * and basic column summary statistics (rows, non-empty, sum, mean, min, max).
 */
import type { CellWithRowAndCol, Sheet } from '@fortune-sheet/core'

/** One column descriptor derived from a worksheet's header row. */
export interface SheetColumnDescriptor {
  readonly index: number
  readonly letter: string
  readonly header: string
}

/** Basic descriptive statistics for one column across data rows. */
export interface ColumnSummaryStats {
  readonly totalRows: number
  readonly nonEmptyCount: number
  readonly numericCount: number
  readonly sum?: number
  readonly mean?: number
  readonly min?: number
  readonly max?: number
}

/** Filter and sort controls applied to one worksheet view. */
export interface SheetAnalysisOptions {
  readonly filterQuery: string
  readonly sortColumn: number | null
  readonly sortDirection: 'asc' | 'desc'
}

/**
 * Convert a zero-based column index into its spreadsheet column letter (`0 -> A`, `26 -> AA`).
 * @param index - zero-based column index.
 * @returns uppercase column letters.
 */
export function columnLetter(index: number): string {
  let n = index + 1
  let result = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    result = String.fromCharCode(65 + rem) + result
    n = Math.floor((n - 1) / 26)
  }
  return result
}

function cellText(cell: CellWithRowAndCol): string {
  const display = cell.v?.m
  if (display !== undefined && String(display).trim() !== '') return String(display)
  const raw = cell.v?.v
  if (raw === undefined) return ''
  return String(raw)
}

function cellNumeric(cell: CellWithRowAndCol): number | undefined {
  const raw = cell.v?.v
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const text = cellText(cell).replace(/[,\s%¥$€£]/g, '')
  if (text === '') return undefined
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Extract addressable column descriptors (letter + row-0 header label) for a worksheet.
 * @param sheet - parsed FortuneSheet worksheet.
 * @returns ordered column descriptors.
 */
export function extractSheetColumns(sheet: Sheet): SheetColumnDescriptor[] {
  const cells = sheet.celldata ?? []
  let maxCol = -1
  const headerByCol = new Map<number, string>()
  for (const cell of cells) {
    if (cell.c > maxCol) maxCol = cell.c
    if (cell.r === 0) {
      const label = cellText(cell).trim()
      if (label !== '') headerByCol.set(cell.c, label)
    }
  }
  const columns: SheetColumnDescriptor[] = []
  for (let col = 0; col <= maxCol; col += 1) {
    const letter = columnLetter(col)
    columns.push({
      index: col,
      letter,
      header: headerByCol.get(col) ?? letter,
    })
  }
  return columns
}

/**
 * Compute basic aggregate statistics for one column across data rows (row 1..N, or row 0 when single-row).
 * @param sheet - parsed FortuneSheet worksheet.
 * @param colIndex - zero-based column index.
 * @returns descriptive counts and numeric aggregates when numeric cells exist.
 */
export function computeColumnStats(sheet: Sheet, colIndex: number): ColumnSummaryStats {
  const cells = sheet.celldata ?? []
  let maxRow = -1
  for (const cell of cells) {
    if (cell.r > maxRow) maxRow = cell.r
  }
  if (maxRow < 0) {
    return { totalRows: 0, nonEmptyCount: 0, numericCount: 0 }
  }
  const startRow = maxRow >= 1 ? 1 : 0
  const totalRows = maxRow - startRow + 1
  let nonEmptyCount = 0
  let numericCount = 0
  let sum = 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY

  for (const cell of cells) {
    if (cell.c !== colIndex || cell.r < startRow) continue
    const text = cellText(cell).trim()
    if (text !== '') nonEmptyCount += 1
    const num = cellNumeric(cell)
    if (num !== undefined) {
      numericCount += 1
      sum += num
      if (num < min) min = num
      if (num > max) max = num
    }
  }

  if (numericCount === 0) {
    return { totalRows, nonEmptyCount, numericCount: 0 }
  }
  return {
    totalRows,
    nonEmptyCount,
    numericCount,
    sum,
    mean: sum / numericCount,
    min,
    max,
  }
}

/**
 * Return a read-only view of one worksheet with keyword row filtering and numeric-aware column sorting
 * applied over data rows while keeping row 0 as a fixed header.
 * @param sheet - original parsed FortuneSheet worksheet.
 * @param options - filter text and optional sort column/direction.
 * @returns original sheet when idle, or transformed clone with re-indexed rows.
 */
export function transformSheetForAnalysis(sheet: Sheet, options: SheetAnalysisOptions): Sheet {
  const query = options.filterQuery.trim().toLowerCase()
  if (query === '' && options.sortColumn === null) return sheet

  const cells = sheet.celldata ?? []
  const headerCells: CellWithRowAndCol[] = []
  const rowsByIndex = new Map<number, CellWithRowAndCol[]>()

  for (const cell of cells) {
    if (cell.r === 0) {
      headerCells.push(cell)
    } else {
      const row = rowsByIndex.get(cell.r)
      if (row !== undefined) row.push(cell)
      else rowsByIndex.set(cell.r, [cell])
    }
  }

  let dataRows = [...rowsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, rowCells]) => rowCells)

  if (query !== '') {
    dataRows = dataRows.filter(rowCells =>
      rowCells.some(cell => cellText(cell).toLowerCase().includes(query)),
    )
  }

  if (options.sortColumn !== null) {
    const col = options.sortColumn
    const dir = options.sortDirection === 'asc' ? 1 : -1
    dataRows.sort((rowA, rowB) => {
      const cellA = rowA.find(cell => cell.c === col)
      const cellB = rowB.find(cell => cell.c === col)
      const textA = cellA === undefined ? '' : cellText(cellA).trim()
      const textB = cellB === undefined ? '' : cellText(cellB).trim()
      if (textA === '' && textB === '') return 0
      if (textA === '') return 1
      if (textB === '') return -1
      const numA = cellA === undefined ? undefined : cellNumeric(cellA)
      const numB = cellB === undefined ? undefined : cellNumeric(cellB)
      if (numA !== undefined && numB !== undefined) {
        return (numA - numB) * dir
      }
      if (numA !== undefined) return -1 * dir
      if (numB !== undefined) return 1 * dir
      return textA.localeCompare(textB) * dir
    })
  }

  const nextCells: CellWithRowAndCol[] = [...headerCells]
  dataRows.forEach((rowCells, rowIdx) => {
    const targetRow = rowIdx + 1
    for (const cell of rowCells) {
      nextCells.push({ ...cell, r: targetRow })
    }
  })

  return {
    ...sheet,
    row: Math.max(dataRows.length + 1, 20),
    celldata: nextCells,
    ...(sheet.config === undefined ? {} : { config: { ...sheet.config, merge: {} } }),
  }
}
