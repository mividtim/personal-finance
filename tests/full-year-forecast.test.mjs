import assert from 'node:assert/strict'
import test from 'node:test'
import snapshots from '../web/workbook-preview-snapshots.js'
import openingAdapter from '../web/workbook-forecast-opening.js'
import maple from '../web/full-year-forecast.js'
import recurrence from '../web/recurrence.js'
import project from '../web/ledger.js'
import scenario from '../web/restaurant-scenario.js'

test('Maple reconciles and projects exact cash and seasonal savings for all 12 months', () => {
  const {day, cents} = openingAdapter.workbookForecastOpening(snapshots['full-year'])
  assert.equal(day, '2033-01-01')
  assert.equal(cents, 415000)
  assert.equal(maple.fullYearThrough, '2033-12-31')
  const entries = maple.fullYearForecastEntries().flatMap(schedule =>
    recurrence.expandMonthly(schedule, day, schedule.until, schedule.overrides))
  assert.equal(entries.length, 108)
  assert.equal(entries.filter(entry => entry.id.startsWith('pay-')).length, 24)
  const {rows} = project(cents, entries, maple.fullYearThrough)
  const before = structuredClone(rows)
  const compare = target => scenario.compareRestaurantForecast(cents, rows, target)
  const result = compare(300000)
  const balances = new Map(rows.map(row => [row.date.slice(0, 7), row.balance]))
  assert.deepEqual([...balances.values()], [
    445000, 475000, 505000, 535000, 565000, 595000,
    610999, 640999, 670999, 700999, 738996, 768996
  ])
  assert.deepEqual(result, {
    baselineEnd: 768996n, scenarioEnd: 1107997n, cumulativeSavings: 339001n,
    monthlySavings: Array.from(balances.keys(), (month, index) =>
      [month, index === 6 ? 35000n : index === 10 ? 24001n : 28000n]),
    firstTargetDate: '2033-11-18', eligibleCount: 12,
    baselineLow: {cents: 175500n, date: '2033-01-03'},
    scenarioLow: {cents: 175500n, date: '2033-01-03'}
  })
  assert.equal(compare(311001).firstTargetDate, '2033-11-18')
  assert.equal(compare(311002).firstTargetDate, '2033-12-18')
  assert.equal(compare(null).firstTargetDate, null)
  assert.deepEqual(rows, before)
})
