import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../web/csv-reconciliation.js', import.meta.url), 'utf8')
const reconcile = runInNewContext(source + '\nreconcileCsv')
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
