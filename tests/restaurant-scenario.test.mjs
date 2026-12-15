import test from 'node:test'
import assert from 'node:assert/strict'
import {expandMonthly} from '../web/recurrence.mjs'
import project from '../web/ledger.js'
import {lanternForecastEntries} from '../web/lantern-forecast.js'
import scenario from '../web/restaurant-scenario.js'

const {restaurantDebit, restaurantScenario, parseRestaurantTarget} = scenario

test('restaurant improvement first reaches the exact target on the twentieth debit', () => {
  assert.deepEqual(restaurantScenario('2033-08-02'), {
    monthlyReduction: 50000, improvement: 1000000, firstTargetDate: '2033-08-02'
  })
  assert.equal(restaurantScenario('2033-09-02').firstTargetDate, '2033-08-02')
})

test('the day before the twentieth debit is below target and leaves baseline intact', () => {
  const through = '2033-08-01'
  const baseline = () => project(0, expandMonthly(restaurantDebit, restaurantDebit.start, through), through)
  const before = baseline()
  assert.equal(before.rows.length, 19)
  assert.equal(before.minimum, -1900000)
  assert.deepEqual(restaurantScenario(through), {
    monthlyReduction: 50000, improvement: 950000, firstTargetDate: null
  })
  assert.equal(restaurantScenario('2032-01-01').improvement, 0)
  assert.deepEqual(baseline(), before)
})

test('target input parses exact cents and rejects invalid or unsafe dollar amounts', () => {
  assert.equal(parseRestaurantTarget(' 9500.01 '), 950001)
  assert.equal(parseRestaurantTarget('1.1'), 110)
  assert.equal(parseRestaurantTarget('0.01'), 1)
  assert.equal(parseRestaurantTarget('90071992547409.91'), Number.MAX_SAFE_INTEGER)
  for (const value of ['', ' ', '0', '0.00', '-1', '1e3', '1.001', 'abc', '90071992547409.92']) {
    assert.equal(parseRestaurantTarget(value), null, value)
  }
})

test('a $9,500 target is first reached on the nineteenth debit', () => {
  const cents = parseRestaurantTarget('9500')
  assert.equal(restaurantScenario('2033-07-01', cents).firstTargetDate, null)
  assert.deepEqual(restaurantScenario('2033-07-02', cents), {
    monthlyReduction: 50000, improvement: 950000, firstTargetDate: '2033-07-02'
  })
  assert.equal(restaurantScenario('2033-08-02', cents).firstTargetDate, '2033-07-02')
  assert.equal(restaurantScenario('2033-07-02').firstTargetDate, null)
  assert.throws(() => restaurantScenario('2033-07-02', 0), RangeError)
})

test('Lantern comparison projects tagged debits in exact cents without changing the baseline', () => {
  const entries = Object.freeze(lanternForecastEntries('2033-01-01').map(Object.freeze))
  const {rows} = project(325007, entries, '2033-02-28')
  const baseline = Object.freeze(rows.map(Object.freeze))
  const compare = target => scenario.compareRestaurantForecast(325007, baseline, target)

  assert.deepEqual(compare(25000), {
    baselineEnd: 335606n, scenarioEnd: 360606n, cumulativeSavings: 25000n,
    monthlySavings: [['2033-01', 10000n], ['2033-02', 15000n]],
    firstTargetDate: '2033-02-08', eligibleCount: 2,
    baselineLow: {cents: 167507n, date: '2033-01-05'},
    scenarioLow: {cents: 167507n, date: '2033-01-05'}
  })
  assert.equal(compare(10000).firstTargetDate, '2033-01-08')
  assert.equal(compare(25001).firstTargetDate, null)
  assert.deepEqual(project(325007, entries, '2033-02-28').rows, baseline)
})

test('missing category, other categories and tagged credits produce no savings', () => {
  const {rows} = project(1000, [
    {date:'2033-01-01', memo:'Restaurant', amount:-300},
    {date:'2033-01-01', category:'groceries', amount:-200},
    {date:'2033-01-01', category:'restaurant', amount:100}
  ], '2033-01-01')
  const expected = {
    baselineEnd: 600n, scenarioEnd: 600n, cumulativeSavings: 0n,
    monthlySavings: [], firstTargetDate: null, eligibleCount: 0
  }
  const {baselineLow, scenarioLow, ...comparison} = scenario.compareRestaurantForecast(1000, rows, 1)
  assert.deepEqual(comparison, expected)
  assert.deepEqual(baselineLow, {cents: 500n, date: '2033-01-01'})
  assert.deepEqual(scenarioLow, baselineLow)
  const openingLow = {cents: 600n, date: null}
  assert.deepEqual(scenario.compareRestaurantForecast(600, [], 1), {
    ...expected, baselineLow: openingLow, scenarioLow: openingLow
  })
})

test('cash lows use posting order and retain the earliest date on ties', () => {
  const {rows} = project(1200, [
    {date: '2033-01-02', category: 'restaurant', amount: -1000},
    {date: '2033-01-02', amount: 300},
    {date: '2033-01-03', amount: -300}
  ], '2033-01-03')
  const comparison = scenario.compareRestaurantForecast(1200, rows, 500)
  assert.deepEqual(comparison.baselineLow, {cents: 200n, date: '2033-01-02'})
  assert.deepEqual(comparison.scenarioLow, {cents: 700n, date: '2033-01-02'})
})
