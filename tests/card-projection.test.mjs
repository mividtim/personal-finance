import test from 'node:test'
import assert from 'node:assert/strict'
import { projectCards } from '../src/card-projection.ts'

function fixture() {
  return {
    openingDate: '2028-02-01', through: '2028-02-29',
    checking: 50000n, checkingReserve: 41000n, targetBasisPoints: 2000,
    cards: [
      { id: 'Kite', openingDebt: 18000n, limit: 50000n, reportDate: '2028-02-10',
        movements: [
          { id: 'kite-later', date: '2028-02-11', kind: 'purchase', amount: 1001n },
          { id: 'kite-pay', date: '2028-02-10', kind: 'payment', amount: 8000n },
        ] },
      { id: 'Clover', openingDebt: 30000n, limit: 100000n, reportDate: '2028-02-20',
        movements: [
          { id: 'clover-pay', date: '2028-02-29', kind: 'payment', amount: 1500n },
          { id: 'clover-future', date: '2028-03-01', kind: 'payment', amount: 9000n },
        ] },
    ],
  }
}

test('individual report dates yield 1/5 and 3/10, weighted to 4/15', () => {
  const input = fixture()
  const before = structuredClone(input)
  const result = projectCards(input)
  assert.deepEqual(result.cards, [
    { id: 'Kite', reportDate: '2028-02-10', reportedDebt: 10000n, closingDebt: 11001n,
      utilization: { used: 10000n, limit: 50000n, withinTarget: true } },
    { id: 'Clover', reportDate: '2028-02-20', reportedDebt: 30000n, closingDebt: 28500n,
      utilization: { used: 30000n, limit: 100000n, withinTarget: false } },
  ])
  assert.deepEqual(result.knownLimitUtilization, { used: 40000n, limit: 150000n, withinTarget: false })
  assert.deepEqual(result.unknownLimitCards, [])
  assert.deepEqual(input, before)
})

test('both payments debit checking once and reserve affects only checking headroom', () => {
  const input = fixture()
  const result = projectCards(input)
  assert.equal(result.checking, 40500n)
  assert.equal(result.checkingHeadroom, -500n)
  assert.deepEqual(projectCards({ ...input, checkingReserve: 0n }), { ...result, checkingHeadroom: 40500n })
})

test('unknown limits retain balances and payments while aggregate coverage is explicit', () => {
  const input = fixture()
  input.cards[0].limit = null
  const result = projectCards(input)
  assert.equal(result.cards[0].utilization, null)
  assert.equal(result.cards[0].reportedDebt, 10000n)
  assert.equal(result.checking, 40500n)
  assert.deepEqual(result.unknownLimitCards, ['Kite'])
  assert.deepEqual(result.knownLimitUtilization, result.cards[1].utilization)
  input.cards[1].limit = null
  assert.equal(projectCards(input).knownLimitUtilization, null)
  assert.equal(projectCards({ ...input, cards: [] }).knownLimitUtilization, null)
})

test('credit balances, over-limit debt and one minor unit beyond a large limit', () => {
  const input = fixture()
  input.through = input.openingDate
  const limit = 9007199254740993n
  Object.assign(input.cards[0], { openingDebt: -40n, reportDate: input.openingDate })
  Object.assign(input.cards[1], { openingDebt: limit + 1n, limit, reportDate: input.openingDate })
  input.targetBasisPoints = 10000
  const result = projectCards(input)
  assert.equal(result.cards[0].reportedDebt, -40n)
  assert.equal(result.cards[0].utilization.used, 0n)
  assert.deepEqual(result.cards[1].utilization, { used: limit + 1n, limit, withinTarget: false })
  assert.equal(result.checking, input.checking)
})

test('rejects invalid money, dates, targets, ambiguous IDs and movement kinds', () => {
  for (const mutate of [
    x => { x.checking = 5.5 },
    x => { x.checkingReserve = -1n },
    x => { x.cards[0].limit = 0n },
    x => { x.cards[0].limit = undefined },
    x => { x.through = '2028-01-31' },
    x => { x.cards[0].reportDate = '2028-02-30' },
    x => { x.cards[0].reportDate = '2028-03-01' },
    x => { x.cards[0].movements[0].date = x.openingDate },
    x => { x.cards[0].movements[0].amount = 0n },
    x => { x.cards[0].movements[0].kind = 'fee' },
    x => { x.targetBasisPoints = 12.5 },
    x => { x.cards[1].id = x.cards[0].id },
    x => { x.cards[1].movements[0].id = x.cards[0].movements[0].id },
  ]) {
    const input = fixture()
    mutate(input)
    assert.throws(() => projectCards(input), { name: /^(Type|Range)Error$/ })
  }
})
