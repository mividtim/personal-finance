// @ts-expect-error Node runs the TypeScript sources directly; the no-emit CI command omits allowImportingTsExtensions.
import { normalizeWorksheet } from './workbook-import.ts'

const scopes = [
  { layout: 'paper-harbor-schedule-v1', sheet: 'Paper Harbor Schedule', checking: 'Paper Harbor Checking' },
  { layout: 'cedar-worksheet-v1', sheet: 'Cedar Worksheet', checking: 'Cedar Checking' }
]
type Entry = ReturnType<typeof normalizeWorksheet>['entries'][number]
type Diagnostic = { row: number | null, field: string, message: string }
type Reason = 'posted' | 'ambiguous' | 'completed-period'
type Preview =
  | { ok: true, staged: Entry[], notStaged: { source: Entry['source'], reason: Reason }[] }
  | { ok: false, staged: [], diagnostics: Diagnostic[] }

function validCutoff(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

function refusal(diagnostics: Diagnostic[]): Preview {
  return { ok: false, staged: [], diagnostics }
}

// Known fictional worksheets share a layout. Row 1 is the header; pass rows 2+ in source
// order: [ISO date, checking account, description, signed decimal, marker].
// Markers are exact: planned, posted, ambiguous, or blank (ambiguous).
export function previewPlannedChecking(exportScope: unknown, completedThrough: unknown): Preview {
  if (!validCutoff(completedThrough))
    return refusal([{ row: null, field: 'completedThrough', message: 'Supply a valid YYYY-MM-DD completed-through date.' }])
  if (typeof exportScope !== 'object' || exportScope === null ||
      !('layout' in exportScope) || typeof exportScope.layout !== 'string' ||
      !('sheet' in exportScope) || typeof exportScope.sheet !== 'string' ||
      !('rows' in exportScope) || !Array.isArray(exportScope.rows))
    return refusal([{ row: null, field: 'scope', message: 'Use the Paper Harbor Schedule v1 fictional export, with an array of data rows.' }])

  const scope = scopes.find(scope => scope.layout === exportScope.layout && scope.sheet === exportScope.sheet)
  if (!scope)
    return refusal([{ row: null, field: 'scope', message: 'Use the Paper Harbor Schedule v1 fictional export, with an array of data rows.' }])
  const { sheet, checking } = scope
  const diagnostics: Diagnostic[] = []
  const markers = new Map<number, string>()
  const registerRows = Array.from(exportScope.rows, (row: unknown, index) => {
    if (!Array.isArray(row) || row.length !== 5 ||
        !Array.from(row).every(cell => typeof cell === 'string')) return null
    const marker = row[4]
    if (!['planned', 'posted', 'ambiguous', ''].includes(marker))
      diagnostics.push({ row: index + 2, field: 'marker', message: 'Use planned, posted, ambiguous, or an empty marker.' })
    markers.set(index + 2, marker)
    return row.slice(0, 4)
  })
  const normalized = normalizeWorksheet('register', sheet, registerRows)
  const fixes: Record<string, string> = {
    columns: 'Provide five text cells: date, account, description, signed amount, marker.',
    date: 'Use a valid YYYY-MM-DD payment date.',
    account: 'Use the fictional ' + checking + ' account.',
    description: 'Supply a nonblank description.',
    amount: 'Use a signed decimal amount with at most two fractional digits.'
  }
  for (const { source, field } of normalized.diagnostics)
    diagnostics.push({ row: source.row, field, message: fixes[field] })
  const seen = new Map<string, number>()
  const staged: Entry[] = []
  const notStaged: { source: Entry['source'], reason: Reason }[] = []
  for (const entry of normalized.entries) {
    const { source, account, date, description, amountMinor } = entry
    if (account !== checking) {
      diagnostics.push({ row: source.row, field: 'account', message: fixes.account })
      continue
    }
    if (date.startsWith('0000')) {
      diagnostics.push({ row: source.row, field: 'date', message: fixes.date })
      continue
    }
    // The same normalized transaction with conflicting markers is still a
    // duplicate. Refuse the whole export rather than guessing which to keep.
    const key = JSON.stringify([date, description, amountMinor.toString()])
    const firstRow = seen.get(key)
    if (firstRow !== undefined) {
      diagnostics.push({ row: source.row, field: 'duplicate', message: 'Review the duplicate transaction on row ' + firstRow + '.' })
      continue
    }
    seen.set(key, source.row)

    const marker = markers.get(source.row)
    if (marker === 'posted') notStaged.push({ source, reason: 'posted' })
    else if (marker === 'ambiguous' || marker === '') notStaged.push({ source, reason: 'ambiguous' })
    else if (marker === 'planned' && date <= completedThrough) notStaged.push({ source, reason: 'completed-period' })
    else if (marker === 'planned') staged.push(entry)
  }
  if (diagnostics.length) {
    diagnostics.sort((a, b) => (a.row ?? 0) - (b.row ?? 0) ||
      (a.field < b.field ? -1 : a.field > b.field ? 1 : 0))
    return refusal(diagnostics)
  }
  return { ok: true, staged, notStaged }
}
