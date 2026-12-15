import test from 'node:test'
import assert from 'node:assert/strict'
import contract from '../web/forecast-read.js'
import project from '../web/ledger.js'

const {readForecast} = contract
const through = '2032-02-29'
const opening = 15000
const reserve = 10000
for (const [debit, minimum, margin, status] of [
  [-5000, 10000, 0, 'On target'],
  [-5001, 9999, -1, 'Below reserve'],
  [-15001, -1, -10001, 'Overdraft']
]) {
  test('readForecast matches register projection for ' + status, t => {
    const entries = [
      {date: '2032-03-01', amount: -90000},
      {date: through, amount: debit},
      {date: through, amount: 6000}
    ]
    const request = {opening, reserve, through, entries}
    const baseline = structuredClone(request)
    const expected = project(opening, entries, through, reserve)
    const result = readForecast(request)
    assert.deepEqual(result, {through, opening, reserve, ...expected})
    assert.deepEqual([result.minimum, result.margin, result.status], [minimum, margin, status])
    assert.deepEqual(result.rows.map(row => row.balance), [minimum, minimum + 6000])
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
    assert.equal(JSON.stringify(readForecast(request)), JSON.stringify(result))
    assert.deepEqual(request, baseline)
    t.diagnostic(JSON.stringify({debit, through, minimum: result.minimum, margin: result.margin, status: result.status}))
  })
}

test('opening can be the low and response rows contain only forecast data', () => {
  const request = {opening: 0, reserve: 0, through, entries: [{date: through, amount: 25, memo: 'Example'}]}
  const result = readForecast(request)
  assert.deepEqual(result, {through, opening: 0, reserve: 0, rows: [{date: through, amount: 25, balance: 25}],
    minimum: 0, margin: 0, status: 'On target'})
  result.rows[0].amount = -1
  assert.equal(request.entries[0].amount, 25)
})

test('reject invalid dates, unsafe cents, negative reserves and arithmetic overflow', () => {
  const request = {opening, entries: [], through, reserve}
  for (const fields of [
    {through: '2031-02-29'}, {entries: [{date: '2032-2-5', amount: 1}]},
    {opening: 1.5}, {reserve: -1}, {reserve: '100'}, {entries: null},
    {entries: [{date: through, amount: Number.MAX_SAFE_INTEGER + 1}]},
    {opening: Number.MAX_SAFE_INTEGER, entries: [{date: through, amount: 1}]},
    {opening: Number.MIN_SAFE_INTEGER, reserve: 1}
  ]) assert.throws(() => readForecast({...request, ...fields}))
})
