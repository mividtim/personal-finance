const csvForecastPlans = new Map([
  ['original', {
    label: 'Bundled fictional plan: Original rent and paycheck',
    entries: [
      [0, 'Generated rent', -145000],
      [3, 'Generated electricity', -12500],
      [5, 'Generated paycheck', 225000],
      [11, 'Generated internet', -6900]
    ]
  }],
  ['alternate', {
    label: 'Bundled fictional plan: Split pay and bills',
    entries: [
      [-1, 'Generated bill before the anchor', -2501],
      [0, 'Generated utility bill', -8755],
      [2, 'Generated first paycheck', 120025],
      [6, 'Generated rent', -160075],
      [13, 'Generated second paycheck', 80010],
      [14, 'Generated bill after the horizon', -4321]
    ]
  }]
])

function csvDateFrom(day, offset) {
  return new Date(Date.parse(day) + offset * 86_400_000).toISOString().split('T')[0]
}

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
  const through = csvDateFrom(day, 14)
  if (through.length !== 10) {
    return { error: 'Forecast horizon exceeds the supported calendar range.' }
  }
  return { day, cents, anchor: csvDateFrom(day, 1), through }
}

function csvForecast({ day, cents, anchor, through }, choice) {
  const plan = csvForecastPlans.get(choice)
  if (!plan) return { error: 'Choose a bundled fictional plan.' }

  const entries = plan.entries.map(([offset, memo, amount]) =>
    ({ date: csvDateFrom(anchor, offset), memo, amount }))
  if (entries.some(entry => entry.date.length !== 10)) {
    return { error: 'A bundled plan date exceeds the supported calendar range.' }
  }
  const included = entries.filter(entry => entry.date >= anchor && entry.date <= through)
  const ignored = entries.filter(entry => entry.date < anchor || entry.date > through)
  try {
    const projection = project(cents, included, through, 0)
    return {
      day, anchor, through, cents, plan: plan.label, ignored, ...projection,
      ending: projection.rows.at(-1)?.balance ?? cents
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { error: 'Projected balances exceed the exact cents range.' }
  }
}
