import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidateOwnerDiagnostics } from '../local-register/owner-diagnostics.mjs'

test('diagnostic session requires an explicit candidate opt-in', () => {
  for (const setting of [undefined, '', '0', 'true']) {
    assert.equal(candidateOwnerDiagnostics(true, setting), undefined)
  }
  assert.equal(candidateOwnerDiagnostics(null, '1'), undefined)
})

test('diagnostic output is fixed, capped per stage, and expires at five minutes', () => {
  let elapsed = 17
  const lines = []
  const report = candidateOwnerDiagnostics(true, '1', () => elapsed, line => lines.push(line))
  report('opaque-fixture-canary')
  report('allow')
  report('owner')
  report('owner')
  elapsed += 299_999
  report('assertion')
  elapsed += 1
  report('trust')
  assert.deepEqual(lines, [
    'Candidate owner denial: owner mismatch.',
    'Candidate owner denial: assertion cardinality.'
  ])
  const failingSink = candidateOwnerDiagnostics(true, '1', () => 0, () => { throw new Error('fixture') })
  assert.doesNotThrow(() => failingSink('trust'))
})
