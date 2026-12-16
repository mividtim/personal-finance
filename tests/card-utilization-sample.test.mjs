import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { release } from 'node:os'
import test from 'node:test'
import { projectCards } from '../src/card-projection.ts'
import { input, reserve, payment, before, after, noKnownLimit, renderCardSample } from './fixtures/card-utilization-sample.mjs'

test('PER-53 snapshot matches the card projection and shows exact known-limit ratios', async () => {
  const page = await readFile(new URL('../web/card-utilization-sample.html', import.meta.url))
  assert.deepEqual(page, Buffer.from(renderCardSample()))

  const metrics = snapshot => [
    ...snapshot.cards.map(card => [card.reportedDebt, card.utilization]),
    snapshot.knownLimitUtilization
  ]
  const ratio = (used, limit) => ({ used, limit, withinTarget: null })
  assert.deepEqual(metrics(before), [
    [60000n, ratio(60000n, 50000n)], [30000n, ratio(30000n, 100000n)],
    [4500n, null], ratio(90000n, 150000n)
  ])
  assert.deepEqual(metrics(after), [
    [30000n, ratio(30000n, 50000n)], [30000n, ratio(30000n, 100000n)],
    [4500n, null], ratio(60000n, 150000n)
  ])
  assert.equal(before.checking - after.checking, payment)
  assert.equal(before.checking - before.checkingHeadroom, reserve)
  assert.equal(after.checking - after.checkingHeadroom, reserve)
  assert.equal(input.checking, before.checking)
  assert.equal(input.cards[0].movements.length, 0)
  assert.deepEqual(metrics(noKnownLimit), [[4500n, null], null])
  assert.deepEqual(noKnownLimit.unknownLimitCards, ['Card C'])
  assert.throws(
    () => projectCards({ ...input, cards: [{ ...input.cards[0], limit: 0n }] }),
    { name: 'RangeError', message: 'Known limits must be positive' }
  )

  console.log('PER-53 Node parity', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    platform: process.platform, release: release(), node: process.version, bytes: page.length,
    before: metrics(before), after: metrics(after), reserve, payment,
    noKnownLimit: metrics(noKnownLimit), literalZeroLimit: 'rejected'
  }, (_key, value) => typeof value === 'bigint' ? value.toString() : value))
})
