import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replayBankEvents } from '../src/sync-replay.ts'

const hold = Object.freeze({
  source: 'reed-moon', account: 'moss-pocket', kind: 'pending', id: 'twig',
  label: 'Cloud thimble', currency: 'XTS', minorUnits: -9007199254740993n
})
const settled = Object.freeze({
  ...hold, kind: 'posted', id: 'bloom', pendingId: hold.id,
  label: 'Cloud thimble final', minorUnits: -9007199254740995n
})

test('PER-10 explicitly linked posting replaces one scoped hold exactly once', () => {
  const sibling = { ...hold, id: 'leaf' }
  const input = Object.freeze([hold, sibling, settled])
  const expected = { pending: [sibling], posted: [settled], review: [], replacements: 1 }
  assert.deepEqual(replayBankEvents(input), expected)
  assert.deepEqual(replayBankEvents([...input, ...input]), expected)
})

test('PER-10 overlapping IDs remain distinct across sources and accounts', () => {
  const acrossAccount = { ...hold, account: 'pebble-pocket' }
  const acrossSource = { ...hold, source: 'fern-moon' }
  const first = { ...settled, id: hold.id }
  const second = { ...first, account: acrossAccount.account }
  const third = { ...first, source: acrossSource.source }
  const holds = [acrossAccount, acrossSource, hold]
  assert.deepEqual(replayBankEvents([...holds, first]), {
    pending: [acrossAccount, acrossSource], posted: [first], review: [], replacements: 1
  })
  assert.deepEqual(replayBankEvents([...holds, first, second, third, second]), {
    pending: [], posted: [first, second, third], review: [], replacements: 3
  })
})

test('PER-10 foreign pending links preserve the hold and enter review', () => {
  for (const scope of [{ account: 'pebble-pocket' }, { source: 'fern-moon' }]) {
    const foreign = { ...settled, ...scope }
    const decoy = { ...foreign, kind: 'pending', id: 'shell' }
    assert.deepEqual(replayBankEvents([hold, decoy, foreign, foreign]), {
      pending: [hold, decoy], posted: [], replacements: 0,
      review: [{ reason: 'missing-linked-pending', posted: foreign, candidateIds: [] }]
    })
  }
})

test('PER-10 ambiguous fallback preserves every hold and reports every scoped candidate', () => {
  const holds = [
    hold, { ...hold, id: 'frond' }, { ...hold, id: 'seed' },
    { ...hold, source: 'fern-moon' }, { ...hold, account: 'pebble-pocket' },
    { ...hold, id: 'drift', minorUnits: -9007199254740992n },
    { ...hold, id: 'glint', currency: 'QZZ' }, { ...hold, id: 'wisp', label: 'Fog bobbin' }
  ]
  const event = { ...hold, kind: 'posted', id: 'bloom' }
  assert.deepEqual(replayBankEvents([...holds, event, event, ...holds]), {
    pending: holds, posted: [], replacements: 0,
    review: [{ reason: 'ambiguous-fallback', posted: event, candidateIds: ['twig', 'frond', 'seed'] }]
  })
})

test('PER-10 fallback distinguishes one exact minor-unit match from none', () => {
  const adjacent = { ...hold, id: 'drift', minorUnits: -9007199254740992n }
  const event = { ...hold, kind: 'posted', id: 'bloom' }
  assert.deepEqual(replayBankEvents([adjacent, hold, event]), {
    pending: [adjacent], posted: [event], review: [], replacements: 1
  })
  assert.deepEqual(replayBankEvents([adjacent, event]), {
    pending: [adjacent], posted: [event], review: [], replacements: 0
  })
  assert.throws(() => replayBankEvents([{ ...hold, minorUnits: 1.5 }]), TypeError)
})
