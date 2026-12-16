import test from 'node:test'
import assert from 'node:assert/strict'
import { projectCardsWithBookedPayment } from '../src/booked-card-payment.ts'
import { projectCards } from '../src/card-projection.ts'

function fixture() {
  return {
    checkingBaseline: {
      accountId: 'Aster checking', currency: 'USD', cutoff: '2036-02-10',
      balance: 90_071_992_547_409_939n, bookedTransferIds: ['booked-101'],
    },
    cardPeriod: {
      currency: 'USD', openingDate: '2036-02-01', through: '2036-02-29',
      checkingReserve: 100_000n,
      cards: [{
        id: 'Finch card', openingDebt: 9000n, limit: 20_000n, reportDate: '2036-02-10',
        movements: [
          { id: 'card-1', date: '2036-02-10', kind: 'payment', amount: 3000n },
          { id: 'card-2', date: '2036-02-12', kind: 'purchase', amount: 701n },
          { id: 'card-3', date: '2036-02-29', kind: 'payment', amount: 1251n },
          { id: 'card-4', date: '2036-03-01', kind: 'payment', amount: 400n },
        ],
      }],
    },
    postedTransfers: [
      { id: 'booked-101', source: 'Aster checking', target: 'Finch card', currency: 'USD',
        effective: '2036-02-10', amount: 3000n },
    ],
    confirmedLinks: [{ movementId: 'card-1', transferId: 'booked-101' }],
  }
}

test('booked payoff leaves checking untouched, future in-window payment debits once, purchase affects only liability', () => {
  const input = fixture()
  const before = structuredClone(input)
  const result = projectCardsWithBookedPayment(input)
  assert.equal(result.checking, 90_071_992_547_408_688n)
  assert.equal(result.checkingHeadroom, 90_071_992_547_308_688n)
  assert.equal(result.cards[0].reportedDebt, 6000n)
  assert.equal(result.cards[0].closingDebt, 5450n)
  assert.deepEqual(result.knownLimitUtilization, { used: 6000n, limit: 20_000n, withinTarget: null })
  assert.deepEqual(input, before)
  const original = projectCards({ ...input.cardPeriod, checking: input.checkingBaseline.balance })
  assert.equal(original.checking, 90_071_992_547_405_688n)
  assert.equal(original.cards[0].closingDebt, 5450n)
})

test('same date and cents never establish identity; a distinct lookalike does not override explicit identity', () => {
  const input = fixture()
  const other = { ...input.postedTransfers[0], id: 'booked-lookalike' }
  input.postedTransfers.unshift(other)
  assert.equal(projectCardsWithBookedPayment(input).checking, 90_071_992_547_408_688n)
  input.confirmedLinks[0].transferId = other.id
  assert.throws(() => projectCardsWithBookedPayment(input), RangeError)
  input.confirmedLinks[0].transferId = 'booked-101'
  input.postedTransfers.pop()
  assert.throws(() => projectCardsWithBookedPayment(input), RangeError)
})

const refusals = {
  'missing confirmation': x => { x.confirmedLinks = [] },
  'repeated confirmation': x => { x.confirmedLinks.push({ ...x.confirmedLinks[0] }) },
  'conflicting transfer link': x => { x.confirmedLinks.push({ movementId: 'card-1', transferId: 'other' }) },
  'conflicting movement link': x => { x.confirmedLinks.push({ movementId: 'card-3', transferId: 'booked-101' }) },
  'unknown movement': x => { x.confirmedLinks[0].movementId = 'unknown' },
  'transfer absent from checking baseline': x => { x.checkingBaseline.bookedTransferIds = [] },
  'duplicate baseline membership': x => { x.checkingBaseline.bookedTransferIds.push('booked-101') },
  'duplicate canonical ID': x => { x.postedTransfers.push({ ...x.postedTransfers[0] }) },
  'duplicate movement ID': x => { x.cardPeriod.cards[0].movements.push({ ...x.cardPeriod.cards[0].movements[0] }) },
  'spaced ID alias': x => { x.postedTransfers.push({ ...x.postedTransfers[0], id: 'booked-101 ' }) },
  'wrong source': x => { x.postedTransfers[0].source = 'Other checking' },
  'wrong target': x => { x.postedTransfers[0].target = 'Other card' },
  'reversed accounts': x => {
    x.postedTransfers[0].source = 'Finch card'
    x.postedTransfers[0].target = 'Aster checking'
  },
  'wrong cents': x => { x.postedTransfers[0].amount = 3001n },
  'wrong sign': x => { x.postedTransfers[0].amount = -3000n },
  'wrong currency in transfer': x => { x.postedTransfers[0].currency = 'CAD' },
  'wrong currency in card period': x => { x.cardPeriod.currency = 'CAD' },
  'not a payment': x => { x.cardPeriod.cards[0].movements[0].kind = 'purchase' },
  'wrong booked date despite being in-window': x => { x.postedTransfers[0].effective = '2036-02-09' },
  'invalid calendar cutoff': x => { x.checkingBaseline.cutoff = '2036-02-30' },
  'booked after checking cutoff': x => { x.checkingBaseline.cutoff = '2036-02-09' },
  'booked on card opening': x => { x.cardPeriod.openingDate = '2036-02-10' },
  'booked after horizon': x => { x.cardPeriod.through = '2036-02-09' },
  'unlinked payment already in checking period': x => { x.cardPeriod.cards[0].movements[2].date = '2036-02-10' },
}

for (const [name, mutate] of Object.entries(refusals)) {
  test('refuses without partial output: ' + name, () => {
    const input = fixture()
    mutate(input)
    const before = structuredClone(input)
    assert.throws(() => projectCardsWithBookedPayment(input), {
      name: 'RangeError', message: 'Unverified card payment link or incompatible opening scope',
    })
    assert.deepEqual(input, before)
  })
}
