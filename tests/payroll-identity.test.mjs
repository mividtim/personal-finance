import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectPayroll } from '../src/payroll.mjs'
import { reconcilePayrollIdentity } from '../src/payroll-identity.ts'

const dates = ['2040-12-14', '2040-12-21', '2040-12-28']
const scope = {
  checkpointId: 'cedar-close', checkingAccountId: 'cedar-current', reserveAccountId: 'cedar-savings',
  currency: 'USD', periodStart: dates[0], cutoff: dates[1], through: dates[2]
}
const pay = dates.map(date => ({
  date, grossCents: 1003, deductionCents: 51, withholdingCents: 101, requestedContributionCents: 200
}))
const checks = projectPayroll(pay, 275, [2, 1])
const events = ['pine', 'ash', 'elm'].map((payEventId, index) => ({
  payEventId, date: dates[index],
  portions: ['checking', 'reserve'].map(role => ({
    role, portionId: payEventId + '-' + role,
    accountId: role === 'checking' ? scope.checkingAccountId : scope.reserveAccountId,
    link: { kind: index === 2 ? 'plan' : 'posted', key: 'source-' + payEventId + '-' + role }
  }))
}))
// Independent arithmetic: $10.03 − $0.51 − $1.01 − [$2.00,$0.75,$0.00]
// gives $6.51/$7.76/$8.51 net; the 2:1 largest-remainder split gives:
const expected = [[434n, 217n], [517n, 259n], [567n, 284n]]
const canonical = events.flatMap((event, i) => event.portions.map((portion, slot) => ({
  ...portion.link, payEventId: event.payEventId, portionId: portion.portionId,
  role: portion.role, accountId: portion.accountId, currency: 'USD', date: dates[i], cents: expected[i][slot]
})))
const bookedChecking = [canonical[0], canonical[2]].map(row => ({
  checkpointId: scope.checkpointId, accountId: scope.checkingAccountId, currency: 'USD',
  periodStart: scope.periodStart, cutoff: scope.cutoff, postedKey: row.key,
  payEventId: row.payEventId, portionId: row.portionId, date: row.date, cents: row.cents
}))
const fixture = () => structuredClone({ scope, checks, events, canonical, bookedChecking })
const deepFreeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

test('before, on, and after approved cutoff: count only explicitly planned checking cents', () => {
  const input = fixture()
  // Same account, role, date, amount but no shared identity.
  input.canonical.push({ ...input.canonical[0], key: 'lookalike',
    payEventId: 'separate-event', portionId: 'separate-portion' })
  const snapshot = structuredClone(input)
  const result = reconcilePayrollIdentity(deepFreeze(input))
  assert.deepEqual(result, { status: 'verified', linked: canonical, futureChecking: [canonical[4]] })
  assert.equal(258_000n + result.futureChecking.reduce((sum, row) => sum + row.cents, 0n), 258_567n)
  assert.deepEqual(input, snapshot)
  // Outputs are not borrowed from the source arrays and repeat deterministically.
  assert.notEqual(result.linked[0], input.canonical[0])
  assert.deepEqual(reconcilePayrollIdentity(input), result)
  assert.deepEqual(projectPayroll(pay, 275, [2, 1]).map(c => [c.grossCents, c.contributionCents,
    c.netCents, c.deposits]), [
    [1003, 200, 651, [434, 217]], [1003, 75, 776, [517, 259]], [1003, 0, 851, [567, 284]]
  ])
})

const refusals = {
  'missing historical membership despite an exact date and posting': f => f.bookedChecking.shift(),
  'duplicate membership': f => f.bookedChecking.push({ ...f.bookedChecking[0] }),
  'membership for another approved close': f => { f.bookedChecking[0].checkpointId = 'wrong-close' },
  'membership for wrong period': f => { f.bookedChecking[0].periodStart = '2040-12-13' },
  'membership for wrong cutoff': f => { f.bookedChecking[0].cutoff = dates[2] },
  'membership for wrong account': f => { f.bookedChecking[0].accountId = scope.reserveAccountId },
  'membership for wrong date': f => { f.bookedChecking[0].date = dates[1] },
  'membership for wrong currency': f => { f.bookedChecking[0].currency = 'EUR' },
  'membership for wrong amount': f => { f.bookedChecking[0].cents += 1n },
  'membership for wrong pay event': f => { f.bookedChecking[0].payEventId = 'unknown' },
  'membership for wrong key': f => { f.bookedChecking[0].postedKey = 'unknown' },
  'future portion claims membership': f => f.bookedChecking.push({ ...f.bookedChecking[0],
    portionId: f.events[2].portions[0].portionId }),
  'unknown canonical key despite same amount/date': f => { f.canonical[0].key = 'other-key' },
  'unknown future plan': f => f.canonical.splice(4, 1),
  'duplicate identical canonical row': f => f.canonical.push({ ...f.canonical[4] }),
  'conflicting second key for one portion': f => f.canonical.push({ ...f.canonical[4], key: 'other-key' }),
  'conflicting second portion for one event role': f => f.canonical.push({ ...f.canonical[4],
    key: 'other-key', portionId: 'other-portion' }),
  'booked and planned evidence for same future portion': f => f.canonical.push({ ...f.canonical[4],
    kind: 'posted', key: 'other-key' }),
  'currency mismatch': f => { f.canonical[4].currency = 'EUR' },
  'signed amount mismatch': f => { f.canonical[4].cents *= -1n },
  'gross mistaken for checking': f => { f.canonical[4].cents = 1003n },
  'reserve account mistaken for checking': f => { f.canonical[4].accountId = scope.reserveAccountId },
  'reserve role mistaken for checking': f => { f.canonical[4].role = 'reserve' },
  'future plan date mismatch': f => { f.canonical[4].date = dates[1] },
  'duplicate event ID': f => { f.events[2].payEventId = f.events[0].payEventId },
  'duplicate portion ID': f => { f.events[2].portions[0].portionId = f.events[0].portions[0].portionId },
  'duplicate declared posting key': f => { f.events[1].portions[0].link.key = f.events[0].portions[0].link.key },
  'swapped split roles': f => f.events[2].portions.reverse(),
  'same account for both roles': f => { f.scope.reserveAccountId = scope.checkingAccountId },
  'future checking declared as already posted': f => { f.events[2].portions[0].link.kind = 'posted' },
  'cutoff-day checking declared as plan': f => { f.events[1].portions[0].link.kind = 'plan' },
  'history before proven scope': f => { f.scope.periodStart = '2040-12-15' },
  'plan after forecast window': f => { f.scope.through = '2040-12-27' },
  'no future window': f => { f.scope.through = f.scope.cutoff },
  'invalid Gregorian date': f => { f.scope.through = '2041-02-29' },
  'unsafe cents in payroll row': f => { f.checks[2].deposits[0] = 2 ** 53 },
  'negative cents in payroll row': f => { f.checks[2].deposits[0] = -1 },
  'payroll output not completely declared': f => f.events.pop(),
}
for (const [name, mutate] of Object.entries(refusals)) {
  test(name + ' produces no partial output', () => {
    const input = fixture()
    mutate(input)
    assert.deepEqual(reconcilePayrollIdentity(deepFreeze(input)), { status: 'unverified' })
  })
}
