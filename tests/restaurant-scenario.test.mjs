import test from 'node:test'
import assert from 'node:assert/strict'
import {expandMonthly} from '../web/recurrence.mjs'
import project from '../web/ledger.js'
import scenario from '../web/restaurant-scenario.js'

const {restaurantDebit, restaurantScenario} = scenario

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
