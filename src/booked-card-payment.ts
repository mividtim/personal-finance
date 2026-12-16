// @ts-ignore Node type stripping loads the source .ts extension; the repo's no-emit tsc does not enable it.
import { projectCards } from './card-projection.ts'
import type { Transfer } from './transfers.ts'

type CardPeriod = Omit<Parameters<typeof projectCards>[0], 'checking'> & { currency: string }
type CheckingBaseline = {
  accountId: string
  currency: string
  /** End-of-day posted cash, already including the canonical booked transfers. */
  cutoff: string
  balance: bigint
  /** Independently captured membership in this specific baseline, not inferred from dates. */
  bookedTransferIds: readonly string[]
}

type Input = {
  checkingBaseline: CheckingBaseline
  /** Independent card liability as of openingDate, before this payment. */
  cardPeriod: CardPeriod
  /** Canonical posted transfer rows, not provisional or user-entered payment guesses. */
  postedTransfers: readonly Transfer[]
  /** Explicit confirmations; this bridge only handles one confirmed association. */
  confirmedLinks: readonly { movementId: string; transferId: string }[]
}

function refuse(): never {
  throw new RangeError('Unverified card payment link or incompatible opening scope')
}

function exactId(id: string) {
  if (typeof id !== 'string' || !id || id !== id.trim()) refuse()
  return id
}

function day(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) refuse()
  const parsed = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) refuse()
  return value
}

/**
 * Project from different anchors: card opening precedes the confirmed payment,
 * while checking already includes its booked debit. No link is inferred, and
 * no other in-period payment may fall within the checking opening scope.
 * Canonical rows, membership and confirmation are caller-supplied evidence;
 * this pure bridge neither reads the ledger nor certifies their provenance.
 */
export function projectCardsWithBookedPayment(input: Input) {
  const { checkingBaseline: baseline, cardPeriod, postedTransfers, confirmedLinks } = input
  exactId(baseline.accountId)
  if (typeof baseline.balance !== 'bigint' || !/^[A-Z]{3}$/.test(baseline.currency) ||
      cardPeriod.currency !== baseline.currency || confirmedLinks.length !== 1) refuse()
  const cutoff = day(baseline.cutoff)
  const opening = day(cardPeriod.openingDate)
  const through = day(cardPeriod.through)
  if (cutoff <= opening || cutoff > through) refuse()

  const booked = new Set<string>()
  for (const id of baseline.bookedTransferIds) {
    exactId(id)
    if (booked.has(id)) refuse()
    booked.add(id)
  }
  const { movementId, transferId } = confirmedLinks[0]
  exactId(movementId)
  if (!booked.has(exactId(transferId))) refuse()
  const seen = new Set<string>()
  let posted: Transfer | undefined
  for (const row of postedTransfers) {
    const id = exactId(row.id)
    if (seen.has(id)) refuse()
    seen.add(id)
    if (id === transferId) posted = row
  }
  if (!posted || posted.source !== baseline.accountId || posted.currency !== baseline.currency ||
      typeof posted.amount !== 'bigint' || posted.amount <= 0n) refuse()
  const effective = day(posted.effective)
  if (effective <= opening || effective > cutoff) refuse()

  let linked = false
  for (const card of cardPeriod.cards) {
    exactId(card.id)
    if (card.id === baseline.accountId) refuse()
    for (const movement of card.movements) {
      const id = exactId(movement.id)
      const date = day(movement.date)
      if (id === movementId) {
        if (linked || movement.kind !== 'payment' || date !== effective ||
            card.id !== posted.target || movement.amount !== posted.amount) refuse()
        linked = true
      } else if (movement.kind === 'payment' && date <= cutoff) {
        refuse()
      }
    }
  }
  if (!linked) refuse()

  // The legacy projector applies each payment to liability and checking once.
  // Neutralize only the already-booked cash effect; the liability is unchanged.
  return projectCards({ ...cardPeriod, checking: baseline.balance + posted.amount })
}
