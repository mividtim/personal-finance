import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeWorksheet } from '../src/workbook-import.ts'

test('equivalent register and cashbook fixtures preserve exact cents, row identity and ordering', () => {
  const register = [
    ['2032-03-01', ' Tin ', 'Paper boat', '-0.01'],
    ['2032-02-29', 'Tin', 'Toy workshop', '90071992547409.93'],
    ['2032-02-29', 'Tin', 'Paint', '-4.5']
  ]
  const cashbook = [
    ['03/01/2032', 'Paper boat', 'Tin', '0.01', ''],
    ['02/29/2032', 'Toy workshop', 'Tin', '', '90071992547409.93'],
    ['02/29/2032', 'Paint', 'Tin', '4.50', '']
  ]
  for (const [layout, rows] of [['register', register], ['cashbook', cashbook]]) {
    const original = structuredClone(rows)
    const sheet = 'Invented ' + layout
    const expected = [
      ['2032-02-29', 9007199254740993n, 'Toy workshop', 3],
      ['2032-02-29', -450n, 'Paint', 4],
      ['2032-03-01', -1n, 'Paper boat', 2]
    ].map(([date, amountMinor, description, row]) =>
      ({ date, amountMinor, account: 'Tin', description, source: { sheet, row } }))
    for (let attempt = 0; attempt < 2; attempt++)
      assert.deepEqual(normalizeWorksheet(layout, sheet, rows), { entries: expected, diagnostics: [] })
    assert.deepEqual(rows, original)
  }
})

test('malformed rows identify each invalid field and preserve later physical row numbers', () => {
  const sheet = 'Invented cashbook'
  const rows = [
    ['02/29/2031', ' ', '', '1', '2'],
    ['01/01/2031', 'Paint', 'Tin', '0.001', ''],
    ['01/01/2031', 'Paint', 'Tin', '', '=1+2'],
    null,
    ['01/01/2031', 'Paint', 'Tin', '', '0']
  ]
  const expected = [[2, 'date'], [2, 'account'], [2, 'description'], [2, 'amount'],
    [3, 'amount'], [4, 'amount'], [5, 'columns']]
  assert.deepEqual(normalizeWorksheet('cashbook', sheet, rows), {
    entries: [{ date: '2031-01-01', account: 'Tin', description: 'Paint',
      amountMinor: 0n, source: { sheet, row: 6 } }],
    diagnostics: expected.map(([row, field]) => ({ source: { sheet, row }, field }))
  })
})

test('register rejects noncanonical dates and nondecimal amounts', () => {
  const sheet = 'Invented register'
  assert.deepEqual(normalizeWorksheet('register', sheet, [['3/1/2032', 'Tin', 'Paint', '1e2']]), {
    entries: [], diagnostics: ['date', 'amount'].map(field => ({ source: { sheet, row: 2 }, field }))
  })
})
