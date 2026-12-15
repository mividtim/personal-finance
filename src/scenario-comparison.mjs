import project from '../web/ledger.js'

function calendarDay(date) {
  const time = Date.parse(date + 'T00:00:00Z')
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw RangeError('Expected a YYYY-MM-DD date')
  }
  return time / 86400000
}

/**
 * Compare named lists of additional ledger entries over one inclusive horizon.
 * The dated opening precedes every row, including same-day rows. The earliest
 * occurrence wins a tied minimum. Baseline entries precede overlays on ties.
 * Both deltas are scenario minus baseline. Positive days mean a later low.
 */
export function compareScenarios({ opening, openingDate, entries, through }, scenarios) {
  if (!Number.isSafeInteger(opening)) throw RangeError('Invalid opening cents')
  const firstDay = calendarDay(openingDate)
  if (calendarDay(through) < firstDay) throw RangeError('Reversed horizon')

  function validateEntries(rows) {
    for (const { date, amount } of rows) {
      if (calendarDay(date) < firstDay) throw RangeError('Entry precedes opening')
      if (!Number.isSafeInteger(amount)) throw RangeError('Invalid entry cents')
    }
  }

  function minimum(rows) {
    const forecast = project(opening, rows, through)
    const atOpening = forecast.minimum === opening
    const date = atOpening ? openingDate : forecast.rows.find(row => row.balance === forecast.minimum).date
    return { cents: forecast.minimum, date, atOpening }
  }

  validateEntries(entries)
  const baseline = minimum(entries)
  const names = new Set()
  const comparisons = scenarios.map(({ name, entries: additions }) => {
    if (typeof name !== 'string' || !name.trim() || names.has(name)) {
      throw TypeError('Expected a unique scenario name')
    }
    names.add(name)
    validateEntries(additions)
    const low = minimum([...entries, ...additions])
    const changeCents = low.cents - baseline.cents
    if (!Number.isSafeInteger(changeCents)) throw RangeError('Minimum change exceeds safe integer cents')
    return { name, minimum: low, changeCents, changeDays: calendarDay(low.date) - calendarDay(baseline.date) }
  })
  comparisons.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return { baseline, comparisons }
}
