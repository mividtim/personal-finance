import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { replayBankEvents } from '../src/sync-replay.ts'
import { realisticCases, replayCases } from './fixtures/sync-replay.mjs'

test('PER-50 bundled browser snapshot matches the PER-10 replay and deliveries exactly', () => {
  const html = readFileSync(new URL('../web/sync-replay.html', import.meta.url), 'utf8')
  const [, snapshot] = html.match(/<script type="application\/json" id="replay-snapshot">([\s\S]*?)<\/script>/)
  const results = replayCases.map(({ id, deliveries }) => ({ id, deliveries, ...replayBankEvents(deliveries) }))
  const expected = JSON.parse(JSON.stringify(results, (_, value) =>
    typeof value === 'bigint' ? value.toString() : value))

  assert.deepEqual(JSON.parse(snapshot), expected)
  console.log('PER-50 Node parity', process.version, JSON.stringify(expected.map(result => ({
    id: result.id,
    deliveries: result.deliveries.length,
    pending: result.pending.length,
    posted: result.posted.map(event => event.minorUnits + ' ' + event.currency),
    review: result.review.map(item => ({ reason: item.reason, candidateIds: item.candidateIds })),
    replacements: result.replacements
  }))))
})

test('PER-51 fictional card results match the shared replay and exact signed cents', () => {
  const html = readFileSync(new URL('../web/sync-replay.html', import.meta.url), 'utf8')
  const [, snapshot] = html.match(/<script type="application\/json" id="realistic-snapshot">([\s\S]*?)<\/script>/)
  const results = realisticCases.map(({ id, deliveries }) => ({ id, deliveries, ...replayBankEvents(deliveries) }))
  const expected = JSON.parse(JSON.stringify(results, (_, value) =>
    typeof value === 'bigint' ? value.toString() : value))
  assert.deepEqual(JSON.parse(snapshot), expected)
  const [card, market] = results
  assert.deepEqual(card.deliveries.map(event => event.minorUnits), [-2000n, -2350n, -2000n, -2350n])
  assert.deepEqual(card.posted, [card.deliveries[1]])
  assert.deepEqual(card.pending, [])
  assert.deepEqual(card.review, [])
  assert.equal(card.replacements, 1)
  assert.deepEqual(market.posted, [])
  assert.deepEqual(market.pending, market.deliveries.slice(0, 2))
  assert.deepEqual(market.review, [{
    reason: 'ambiguous-fallback', posted: market.deliveries[2],
    candidateIds: ['market-hold-1', 'market-hold-2']
  }])
  assert.equal(market.replacements, 0)
  console.log('PER-51 Node parity', process.version, JSON.stringify({
    currency: 'USD', holdCents: '-2000', finalizedCents: card.posted[0].minorUnits.toString(),
    finalizedCount: card.posted.length, ambiguousCountedCents: '0',
    ambiguousCandidates: market.review[0].candidateIds
  }))
})
