// The last imported date is an end-of-day checkpoint. Every projection follows it.
function csvForecastOpening(rows, account, reconciliation) {
  if (reconciliation.discrepancy !== 0n) {
    return { error: 'Forecast requires a matching reconciliation.' }
  }
  if (rows.some(row => row[2] !== account)) {
    return { error: 'Forecast requires a single-account CSV.' }
  }

  const cents = Number(reconciliation.calculated)
  if (!Number.isSafeInteger(cents)) {
    return { error: 'Forecast opening exceeds the exact cents range.' }
  }
  const day = rows.reduce((latest, row) => row[1] > latest ? row[1] : latest, '')
  const start = Date.parse(day)
  const future = offset => new Date(start + offset * 86_400_000).toISOString()
  const horizon = future(14)
  if (horizon.startsWith('+')) {
    return { error: 'Forecast horizon exceeds the supported calendar range.' }
  }
  return { day, cents, through: horizon.slice(0, 10) }
}

function csvForecast({ day, cents, through }) {
  const start = Date.parse(day)
  const future = offset => new Date(start + offset * 86_400_000).toISOString().slice(0, 10)
  const entries = [
    [1, 'Generated rent', -145000],
    [4, 'Generated electricity', -12500],
    [6, 'Generated paycheck', 225000],
    [12, 'Generated internet', -6900]
  ].map(([offset, memo, amount]) => ({ date: future(offset), memo, amount }))
  try {
    return { day, through, cents, ...project(cents, entries, through, 0) }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { error: 'Projected balances exceed the exact cents range.' }
  }
}
