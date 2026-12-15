type Observation = {
  source: string
  account: string
  id: string
  label: string
  currency: string
  minorUnits: bigint
}

type Pending = Observation & { kind: 'pending' }
type Posted = Observation & { kind: 'posted', pendingId?: string }
export type BankEvent = Pending | Posted

type Review = {
  reason: 'ambiguous-fallback' | 'missing-linked-pending'
  posted: Posted
  candidateIds: string[] // Relative to the posted event's source and account.
}

function key(event: Observation, kind: BankEvent['kind'], id = event.id) {
  return JSON.stringify([event.source, event.account, kind, id])
}

// Replay an ordered fixture from an empty state. IDs are stable within each
// source, account and event kind. Consumed pending IDs stay in delivery history.
export function replayBankEvents(events: readonly BankEvent[]) {
  const seen = new Set<string>()
  const pending = new Map<string, Pending>()
  const posted: Posted[] = []
  const review: Review[] = []
  let replacements = 0

  for (const event of events) {
    if (typeof event.minorUnits !== 'bigint') throw new TypeError('minorUnits must be bigint')
    const eventKey = key(event, event.kind)
    if (seen.has(eventKey)) continue
    seen.add(eventKey)

    if (event.kind === 'pending') {
      pending.set(eventKey, event)
      continue
    }

    if (event.pendingId !== undefined) {
      if (!pending.delete(key(event, 'pending', event.pendingId))) {
        review.push({ reason: 'missing-linked-pending', posted: event, candidateIds: [] })
        continue
      }
      replacements++
    } else {
      const candidates = [...pending.values()].filter(candidate =>
        candidate.source === event.source && candidate.account === event.account &&
        candidate.label === event.label && candidate.currency === event.currency &&
        candidate.minorUnits === event.minorUnits)
      if (candidates.length > 1) {
        review.push({
          reason: 'ambiguous-fallback', posted: event,
          candidateIds: candidates.map(candidate => candidate.id)
        })
        continue
      }
      if (candidates.length === 1) {
        pending.delete(key(candidates[0], 'pending'))
        replacements++
      }
    }
    posted.push(event)
  }
  return { pending: [...pending.values()], posted, review, replacements }
}
