const restaurantDebit = Object.freeze({
  id: 'fictional-restaurant',
  start: '2032-01-02',
  amount: -100000
})
const restaurantTarget = 1000000

const expandRestaurantDebits = typeof module !== 'undefined'
  ? require('./recurrence.js').expandMonthly
  : globalThis.expandMonthly

function parseRestaurantTarget(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim())
  if (!match) return null
  const cents = Number(match[1] + (match[2] ?? '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

function restaurantScenario(through, targetCents = restaurantTarget) {
  if (!Number.isSafeInteger(targetCents) || targetCents <= 0) {
    throw new RangeError('Restaurant target must be a positive safe integer in cents.')
  }
  const monthlyReduction = -restaurantDebit.amount / 2
  const rows = through < restaurantDebit.start ? [] :
    expandRestaurantDebits(restaurantDebit, restaurantDebit.start, through)
  let improvement = 0
  let firstTargetDate = null
  for (const {date} of rows) {
    improvement += monthlyReduction
    if (firstTargetDate === null && improvement >= targetCents) firstTargetDate = date
  }
  return {monthlyReduction, improvement, firstTargetDate}
}

// Rows come from the baseline projection in chronological order. Keep differences
// in bigint cents so the scenario and cumulative savings stay exact.
function compareRestaurantForecast(openingCents, baselineRows, targetCents, onSavings) {
  let cumulativeSavings = 0n
  let firstTargetDate = null
  let eligibleCount = 0
  const monthlySavings = new Map()
  // The opening precedes all postings. A strict comparison keeps the first low.
  let baselineLow = {cents: BigInt(openingCents), date: null}
  let scenarioLow = baselineLow
  for (const row of baselineRows) {
    if (row.category === 'restaurant' && row.amount < 0) {
      eligibleCount++
      // Round the savings down to a whole cent on each debit.
      const savings = -BigInt(row.amount) / 2n
      const month = row.date.slice(0, 7)
      monthlySavings.set(month, (monthlySavings.get(month) ?? 0n) + savings)
      cumulativeSavings += savings
      const reachesTarget = targetCents !== null && firstTargetDate === null &&
        cumulativeSavings >= BigInt(targetCents)
      if (reachesTarget) firstTargetDate = row.date
      onSavings?.(row, savings, cumulativeSavings, reachesTarget)
    }
    const baselineCents = BigInt(row.balance)
    const scenarioCents = baselineCents + cumulativeSavings
    if (baselineCents < baselineLow.cents) baselineLow = {cents: baselineCents, date: row.date}
    if (scenarioCents < scenarioLow.cents) scenarioLow = {cents: scenarioCents, date: row.date}
  }
  const baselineEnd = BigInt(baselineRows.at(-1)?.balance ?? openingCents)
  return {
    baselineEnd, scenarioEnd: baselineEnd + cumulativeSavings, cumulativeSavings,
    monthlySavings: [...monthlySavings], firstTargetDate, eligibleCount, baselineLow, scenarioLow
  }
}

if (typeof module !== 'undefined') {
  module.exports = {restaurantDebit, restaurantScenario, parseRestaurantTarget, compareRestaurantForecast}
} else {
  const period = document.querySelector('#restaurant-forecast-period')
  const example = document.querySelector('#restaurant-example')
  const exampleHorizon = document.querySelector('#restaurant-example-horizon')
  const horizon = document.querySelector('#restaurant-horizon')
  const target = document.querySelector('#restaurant-target')
  const result = document.querySelector('#restaurant-result')
  const cashRisk = document.querySelector('#restaurant-cash-risk')
  const fullYearTarget = document.querySelector('#full-year-target')
  const fullYearPathRegion = document.querySelector('#full-year-cash-path-region')
  const fullYearPath = document.querySelector('#full-year-cash-path')

  const breakdown = document.querySelector('#restaurant-breakdown')
  const breakdownTable = document.querySelector('#restaurant-breakdown-table')
  const breakdownEmpty = document.querySelector('#restaurant-breakdown-empty')

  function appendSavingsRow(row, savings, runningSavings, reachesTarget) {
    const overrideApplied = row.entry && Object.hasOwn(row.entry.overrides, row.date)
    const cells = [
      row.date, row.memo, overrideApplied ? 'Applied' : 'None',
      money(row.amount), money(BigInt(row.amount) + savings),
      money(savings), money(runningSavings), reachesTarget ? 'First reached' : ''
    ]
    const displayedRow = breakdownTable.tBodies[0].insertRow()
    for (const value of cells) displayedRow.insertCell().textContent = value
  }

  function renderFullYearPath(rows, monthlySavings) {
    const balanceByMonth = new Map(rows.map(({date, balance}) => [date.slice(0, 7), balance]))
    const savingsByMonth = new Map(monthlySavings)
    const body = fullYearPath.tBodies[0]
    body.replaceChildren()
    let balance = opening
    let savings = 0n
    for (let month = 1; month <= 12; month++) {
      const prefix = openingDay.slice(0, 5) + String(month).padStart(2, '0')
      if (prefix > through.slice(0, 7)) break
      const lastDay = new Date(Date.UTC(Number(openingDay.slice(0, 4)), month, 0))
        .toISOString().slice(0, 10)
      balance = balanceByMonth.get(prefix) ?? balance
      savings += savingsByMonth.get(prefix) ?? 0n
      const row = body.insertRow()
      row.insertCell().textContent = lastDay < through ? lastDay : through
      row.insertCell().textContent = money(balance)
      row.insertCell().textContent = money(BigInt(balance) + savings)
    }
  }

  const describeLow = ({cents, date}) =>
    `lowest cash ${money(cents)} on ${date ?? openingDay}${date === null ? ' (opening)' : ''}, reserve margin ${money(cents - BigInt(reserve))}.`
  globalThis.renderRestaurantScenario = () => {
    const linked = restaurantForecastSource !== null
    const isFullYear = loadedWorkbook === 'full-year'
    fullYearTarget.hidden = !isFullYear
    fullYearPathRegion.hidden = !isFullYear
    breakdown.hidden = !isFullYear
    if (!isFullYear) breakdown.open = false
    breakdownTable.tBodies[0].replaceChildren()
    example.hidden = exampleHorizon.hidden = linked
    period.hidden = cashRisk.hidden = !linked
    if (linked) {
      period.textContent = `${restaurantForecastSource}. Forecast ${openingDay} through ${through}. Cut tagged fictional restaurant debits by 50%, rounding savings down to whole cents per debit.`
    }
    const targetCents = parseRestaurantTarget(target.value)
    const targetError = targetCents === null
      ? 'Enter a target from $0.01 to $90,071,992,547,409.91 using digits and up to two decimal places.'
      : ''
    target.setCustomValidity(targetError)
    const horizonError = linked || horizon.validity.valid ? '' : 'Enter a scenario date through 9999-12-31.'
    let comparison
    if (linked) {
      const {rows} = project(opening, forecastEntries(), through, reserve)
      comparison = compareRestaurantForecast(opening, rows, targetCents,
        isFullYear ? appendSavingsRow : undefined)
      if (isFullYear) {
        renderFullYearPath(rows, comparison.monthlySavings)
        breakdownTable.hidden = comparison.eligibleCount === 0
        breakdownEmpty.hidden = comparison.eligibleCount !== 0
      }
      cashRisk.textContent = `Baseline ${describeLow(comparison.baselineLow)} Scenario ${describeLow(comparison.scenarioLow)}`
    }
    if (targetError || horizonError) {
      result.textContent = [targetError, horizonError].filter(Boolean).join(' ')
      return
    }
    if (linked) {
      const monthly = comparison.eligibleCount
        ? 'Monthly improvement (other months $0.00) · ' + comparison.monthlySavings
          .map(([month, savings]) => `${month} ${money(savings)}`).join(', ') + '.'
        : 'No eligible tagged fictional restaurant debits in this forecast period.'
      const targetStatus = comparison.firstTargetDate
        ? `First reaches ${money(targetCents)} on ${comparison.firstTargetDate}.`
        : `Target not reached through ${through}.`
      result.textContent = `Baseline end balance ${money(comparison.baselineEnd)}. Scenario end balance ${money(comparison.scenarioEnd)}. Cumulative savings ${money(comparison.cumulativeSavings)}. ${monthly} ${targetStatus}`
      return
    }
    const {monthlyReduction, improvement, firstTargetDate} = restaurantScenario(horizon.value, targetCents)
    result.textContent = firstTargetDate
      ? `${money(monthlyReduction)} less per month. First reaches ${money(targetCents)} on ${firstTargetDate}.`
      : `${money(monthlyReduction)} less per month. Target not reached through ${horizon.value} (${money(improvement)} cumulative improvement).`
  }
  target.addEventListener('input', renderRestaurantScenario)
  horizon.addEventListener('input', renderRestaurantScenario)
  renderRestaurantScenario()
}
