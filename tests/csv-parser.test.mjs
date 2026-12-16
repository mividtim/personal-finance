import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { normalizeWorksheet } from '../src/workbook-import.ts'

const read = name => readFileSync(new URL('../web/' + name, import.meta.url), 'utf8')
const preview = runInNewContext(read('csv-parser.js') + '\npreviewCsv')
const register = 'date,account,description,amount'
const cashbook = 'date,description,account,money out,money in'

test('PER-49 register and cashbook match the workbook adapter and hand-checked Cedar close', () => {
  const registerRows = [
    '2034-02-27,Cedar Checking,Reimbursement,+325.00',
    '2034-02-28,Cedar Checking,Groceries,-105.50',
    '2034-03-01,Cedar Checking,Transit,-44.50'
  ]
  const cashbookRows = [
    '02/27/2034, Reimbursement , Cedar Checking ,,325',
    '02/28/2034,Groceries,Cedar Checking,105.50,',
    '03/01/2034,Transit,Cedar Checking,44.5,'
  ]
  const signed = preview([register, ...registerRows].join('\n'))
  const split = preview([cashbook, ...cashbookRows].join('\n'))
  assert.equal(signed.layout, 'Register')
  assert.equal(split.layout, 'Cashbook')
  assert.equal(signed.errors.length + split.errors.length, 0)
  assert.deepEqual(split.rows, signed.rows)
  const adapter = normalizeWorksheet('cashbook', 'Fictional Cedar', cashbookRows.map(row => row.split(',')))
  assert.equal(adapter.diagnostics.length, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(split.rows)), adapter.entries.map(entry =>
    [entry.source.row, entry.date, entry.account, entry.description, String(entry.amountMinor)]))
  const cents = Array.from(split.rows, row => BigInt(row[4]))
  assert.deepEqual(cents, [32500n, -10550n, -4450n])
  const close = cents.reduce((balance, amount) => balance + amount, 237500n)
  assert.equal(close, 255000n)
  console.log('PER-49 Node Cedar cents', JSON.stringify({
    amounts: cents.map(String), opening: '237500', close: String(close)
  }))
})

test('PER-49 rejects ambiguous, unsafe and malformed cashbook records', () => {
  const result = preview([
    cashbook,
    '02/29/2032,Exact debit,Demo,90071992547409.91,',
    '02/29/2032,Exact credit,Demo,,90071992547409.91',
    '02/29/2032,Debit zero,Demo,0,',
    '02/29/2032,Credit zero,Demo,,0.00',
    '02/29/2032,Both,Demo,0,0',
    '02/29/2032,Neither,Demo,, ',
    '02/29/2032,Overflow,Demo,90071992547409.92,',
    '02/29/2032,Plus sign,Demo,,+1',
    '02/29/2032,Negative,Demo,-1,',
    '02/29/2032,Fraction,Demo,,1.001',
    '02/29/2034,Bad date,Demo,,1',
    '2032-02-29,Wrong format,Demo,,1',
    '02/29/2032,Six fields,Demo,,1,'
  ].join('\n'))
  assert.equal(result.message, '4 valid, 9 invalid.')
  assert.deepEqual(Array.from(result.rows, row => row[4]), ['-9007199254740991', '9007199254740991', '0', '0'])
  assert.deepEqual(Array.from(result.errors, error => Number(/^Record (\d+)/.exec(error)[1])),
    [6, 7, 8, 9, 10, 11, 12, 13, 14])
  assert.match(preview(cashbook + ',extra').message, /exact register or cashbook header/)
})
