import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../web/csv-reconciliation.js', import.meta.url), 'utf8')
const reconcileCsv = runInNewContext(source + '\nreconcileCsv')
const reconcile = (...args) => reconcileCsv(...args, '2034-01-03', '2034-01-03')
const row = (account, cents) => [2, '2034-01-03', account, 'Generated', cents]

test('reconciles only the selected account and calculates signed cents independently', () => {
  const parsed = { rows: [row('Checking', '10'), row('Checking', '-3'), row('Savings', '199')] }
  for (const [expected, difference] of [['1.07', 0n], ['1.02', 5n], ['1.12', -5n]]) {
    const result = reconcile(parsed, 'Checking', '1.00', expected)
    assert.equal(result.calculated, 107n)
    assert.equal(result.discrepancy, difference)
  }
})

test('keeps accumulated cents exact past Number.MAX_SAFE_INTEGER', () => {
  const parsed = { rows: [row('Checking', '9007199254740991'), row('Checking', '2')] }
  const result = reconcile(parsed, 'Checking', '0.01', '90071992547409.91')
  assert.equal(result.calculated, 9007199254740994n)
  assert.equal(result.discrepancy, 3n)
})

test('refuses partial imports, missing or unmatched accounts, and invalid assertions', () => {
  const parsed = { rows: [row('Checking', '10')] }
  assert.match(reconcile({ ...parsed, errors: ['Invalid Savings row'] }, 'Checking', '0.00', '0.10').message, /no invalid rows/)
  assert.match(reconcile({ rows: [] }, 'Checking', '0.00', '0.10').message, /valid rows/)
  for (const account of ['', 'checking', 'Checking ']) {
    assert.match(reconcile(parsed, account, '0.00', '0.10').message, /Choose an account/)
  }
  for (const balance of ['', '0.1', '0.10\n', '1e1', '90071992547409.92']) {
    assert.match(reconcile(parsed, 'Checking', balance, '0.10').message, /Enter both balances/)
    assert.match(reconcile(parsed, 'Checking', '0.00', balance).message, /Enter both balances/)
  }
})

test('refuses missing, nonexistent, reversed and empty statement periods', () => {
  const parsed = { rows: [row('Checking', '10')] }
  for (const [start, end, error] of [
    ['', '2034-01-03', /both statement dates/],
    ['2034-02-30', '2034-03-01', /valid statement dates/],
    ['2034-01-04', '2034-01-03', /on or before/],
    ['2034-01-04', '2034-01-05', /No rows/]
  ]) {
    const result = reconcileCsv(parsed, 'Checking', '0.00', '0.10', start, end)
    assert.match(result.message, error)
    assert.equal(result.calculated, undefined)
  }
})
