import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { replayBankEvents } from '../src/sync-replay.ts'
import { replayCases } from './fixtures/sync-replay.mjs'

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
