import { performance } from 'node:perf_hooks'

const lines = new Map([
  ['assertion', 'Candidate owner denial: assertion cardinality.'],
  ['trust', 'Candidate owner denial: trust unavailable.'],
  ['verification', 'Candidate owner denial: assertion verification.'],
  ['owner', 'Candidate owner denial: owner mismatch.']
])

// One process-local session at startup, five minutes and one line per stage.
// No request data or dynamic text can reach the sink.
export function candidateOwnerDiagnostics(candidate, setting, now = () => performance.now(),
  write = line => console.error(line)) {
  if (!candidate || setting !== '1') return undefined
  const expires = now() + 300_000
  const seen = new Set()
  return stage => {
    const line = lines.get(stage)
    if (!line || seen.has(stage) || now() >= expires) return
    seen.add(stage)
    try { write(line) } catch { /* Diagnostics must not affect the response. */ }
  }
}
