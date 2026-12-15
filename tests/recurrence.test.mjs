import test from 'node:test'
import assert from 'node:assert/strict'
import {expandMonthly} from '../web/recurrence.mjs'
import project from '../web/ledger.js'

const schedule = Object.freeze({id: 'fixture-a', start: '2031-12-31', amount: -105})
const windowRows = (from, through) => expandMonthly(schedule, from, through)

test('includes both bounds across New Year and restores the anchor after leap February', () => {
  const rows = windowRows('2031-12-31', '2032-03-31')
  assert.deepEqual(rows.map(row => row.date), ['2031-12-31', '2032-01-31', '2032-02-29', '2032-03-31'])
  assert.deepEqual(windowRows('2031-12-30', '2031-12-30'), [])
  assert.deepEqual(windowRows('2032-01-01', '2032-01-30'), [])
  assert.deepEqual(windowRows('2032-02-29', '2032-02-29'), [rows[2]])
  assert.deepEqual(windowRows('2033-02-01', '2033-03-31').map(row => row.date), ['2033-02-28', '2033-03-31'])
})

test('stable schedule/date ids survive overlapping windows and distinguish same-day schedules', () => {
  const through = '2032-01-31'
  const [row] = windowRows(through, through)
  assert.equal(row.id, 'fixture-a/2032-01-31')
  assert.deepEqual(windowRows(schedule.start, through).at(-1), row)
  const [other] = expandMonthly({...schedule, id: 'fixture-b'}, through, through)
  assert.notEqual(other.id, row.id)
})

test('one-off amounts replace only their occurrence and project exactly as integer cents', () => {
  const through = '2032-03-31'
  const overrides = Object.freeze({'2032-01-31': 211, '2032-02-29': 0, '2032-03-01': 777})
  const rows = expandMonthly(schedule, schedule.start, through, overrides)
  assert.deepEqual(rows.map(row => row.amount), [-105, 211, 0, -105])
  assert.deepEqual(rows.map(row => row.id), windowRows(schedule.start, through).map(row => row.id))
  assert.ok(rows.every(row => row.scheduled === true))
  assert.deepEqual(project(1000, rows, through).rows.map(row => row.balance), [895, 1106, 1106, 1001])
})

test('preserves the safe integer limits and rejects inexact amounts and invalid bounds', () => {
  for (const amount of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
    const [row] = expandMonthly({...schedule, amount}, schedule.start, schedule.start)
    assert.equal(project(0, [row], schedule.start).rows[0].balance, amount)
  }
  for (const amount of [1.5, Number.MAX_SAFE_INTEGER + 1, '105']) {
    assert.throws(() => expandMonthly({...schedule, amount}, schedule.start, schedule.start), RangeError)
    assert.throws(() => expandMonthly(schedule, schedule.start, schedule.start, {[schedule.start]: amount}), RangeError)
  }
  assert.throws(() => windowRows('2031-02-29', schedule.start), RangeError)
  assert.throws(() => windowRows('2032-01-01', schedule.start), RangeError)
})
