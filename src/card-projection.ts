/** One projection uses a single currency and bigint minor units. Opening balances
 * are end-of-day. Events after opening and through the inclusive horizon post once.
 * Each card has one estimated report date inside that window (opening is allowed).
 * Reporting uses end-of-day debt, so same-day payments count. Aggregate utilization
 * combines snapshots at the individual report dates, which may differ.
 * Credit balances count as zero utilized. Over-limit ratios may exceed one.
 * A null limit excludes both debt and limit from the known-limit ratio.
 * No interest, fees, recurring cycles, or other checking movements are inferred.
 */
type Movement = {
  id: string
  date: string
  kind: 'purchase' | 'payment'
  amount: bigint
}

type Card = {
  id: string
  openingDebt: bigint
  limit: bigint | null
  reportDate: string
  movements: readonly Movement[]
}

type Projection = {
  openingDate: string
  through: string
  checking: bigint
  checkingReserve: bigint
  cards: readonly Card[]
  targetBasisPoints?: number
}

function day(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError('Expected YYYY-MM-DD')
  }
  const parsed = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new RangeError('Invalid calendar date')
  }
}

function money(value: bigint) {
  if (typeof value !== 'bigint') throw new TypeError('Expected bigint minor units')
}

function unique(id: string, seen: Set<string>) {
  if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
    throw new RangeError('Expected a nonempty unique ID')
  }
  seen.add(id)
}

/** Ratios preserve their numerator and denominator. Targets are inclusive. */
export function projectCards(input: Projection) {
  const { openingDate, through, checkingReserve, targetBasisPoints } = input
  day(openingDate)
  day(through)
  if (through < openingDate) throw new RangeError('Horizon precedes opening')
  money(input.checking)
  money(checkingReserve)
  if (checkingReserve < 0n) throw new RangeError('Negative checking reserve')
  if (targetBasisPoints !== undefined && (!Number.isInteger(targetBasisPoints) ||
      targetBasisPoints < 0 || targetBasisPoints > 10000)) {
    throw new RangeError('Target must be 0 to 10000 whole basis points')
  }
  function utilization(used: bigint, limit: bigint) {
    return {
      used, limit,
      withinTarget: targetBasisPoints === undefined ? null :
        used * 10000n <= limit * BigInt(targetBasisPoints),
    }
  }

  const cardIds = new Set<string>()
  const movementIds = new Set<string>()
  const unknownLimitCards: string[] = []
  let knownUsed = 0n
  let knownLimit = 0n
  let checking = input.checking
  const cards = input.cards.map(card => {
    unique(card.id, cardIds)
    money(card.openingDebt)
    if (card.limit !== null) {
      money(card.limit)
      if (card.limit <= 0n) throw new RangeError('Known limits must be positive')
    }
    day(card.reportDate)
    if (card.reportDate < openingDate || card.reportDate > through) {
      throw new RangeError('Report date outside projection')
    }
    let reportedDebt = card.openingDebt
    let closingDebt = card.openingDebt
    for (const event of card.movements) {
      unique(event.id, movementIds)
      day(event.date)
      if (event.date <= openingDate) throw new RangeError('Movement overlaps opening balance')
      money(event.amount)
      if (event.amount <= 0n) throw new RangeError('Movement amount must be positive')
      if (event.kind !== 'purchase' && event.kind !== 'payment') {
        throw new RangeError('Unknown movement kind')
      }
      if (event.date > through) continue
      const delta = event.kind === 'payment' ? -event.amount : event.amount
      closingDebt += delta
      if (event.date <= card.reportDate) reportedDebt += delta
      if (event.kind === 'payment') checking -= event.amount
    }
    const used = reportedDebt > 0n ? reportedDebt : 0n
    if (card.limit === null) {
      unknownLimitCards.push(card.id)
    } else {
      knownUsed += used
      knownLimit += card.limit
    }
    return { id: card.id, reportDate: card.reportDate, reportedDebt, closingDebt,
      utilization: card.limit === null ? null : utilization(used, card.limit) }
  })
  return { cards, checking, checkingHeadroom: checking - checkingReserve, unknownLimitCards,
    knownLimitUtilization: knownLimit === 0n ? null : utilization(knownUsed, knownLimit) }
}
