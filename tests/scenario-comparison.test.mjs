import test from 'node:test'
import assert from 'node:assert/strict'
import project from '../web/ledger.js'
import { compareScenarios } from '../src/scenario-comparison.mjs'

const entry = (date, amount) => ({ date, amount })

test('two independent overlays move the earliest low by signed cents and calendar days', () => {
  const input = {
    opening: 10000, openingDate: '2032-02-27', through: '2032-03-02',
    entries: [entry('2032-03-01', -150), entry('2032-02-28', -3001), entry('2032-02-29', 150)]
  }
  const scenarios = [
    { name: 'Later repair', entries: [entry('2032-02-27', 1001), entry('2032-03-02', -501)] },
    { name: 'Early payment', entries: [entry('2032-02-27', -4002), entry('2032-02-27', 5000)] }
  ]
  const original = structuredClone({ input, scenarios })
  const forecast = () => project(input.opening, input.entries, input.through)
  const originalForecast = structuredClone(forecast())
  const expected = {
    baseline: { cents: 6999, date: '2032-02-28', atOpening: false },
    comparisons: [
      { name: 'Early payment', minimum: { cents: 5998, date: '2032-02-27', atOpening: false }, changeCents: -1001, changeDays: -1 },
      { name: 'Later repair', minimum: { cents: 7499, date: '2032-03-02', atOpening: false }, changeCents: 500, changeDays: 3 }
    ]
  }
  for (const order of [scenarios, scenarios, [...scenarios].reverse()]) {
    assert.deepEqual(compareScenarios(input, order), expected)
    assert.deepEqual({ input, scenarios }, original)
    assert.deepEqual(forecast(), originalForecast)
  }
})

test('opening wins ties and empty horizons, and same-day baseline entries precede overlays', () => {
  const input = { opening: 500, openingDate: '2032-03-01', through: '2032-03-01',
    entries: [entry('2032-03-01', 200), entry('2032-03-01', -200), entry('2032-03-02', -999)] }
  const opening = { cents: 500, date: input.openingDate, atOpening: true }
  assert.deepEqual(compareScenarios({ ...input, entries: [] }, []).baseline, opening)
  assert.deepEqual(compareScenarios(input, []).baseline, opening)
  const credited = { ...input, entries: [entry(input.openingDate, 200)] }
  const result = compareScenarios(credited, [{ name: 'Fee', entries: [entry('2032-03-01', -201)] }])
  assert.deepEqual(result, { baseline: opening, comparisons: [
    { name: 'Fee', minimum: { cents: 499, date: input.openingDate, atOpening: false }, changeCents: -1, changeDays: 0 }
  ] })
})

test('rejects an inexact delta even when both minima are safe integer cents', () => {
  const date = '2032-03-01'
  const max = Number.MAX_SAFE_INTEGER
  const input = { opening: max, openingDate: date, through: date, entries: [] }
  assert.throws(() => compareScenarios(input, [{ name: 'Two payments', entries: [entry(date, -max), entry(date, -2)] }]), /safe integer cents/)
})
