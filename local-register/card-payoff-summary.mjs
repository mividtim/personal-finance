import { readApprovedPayoffMembership } from '../src/approved-payoff-membership.ts'
import { projectCardsWithBookedPayment } from '../src/booked-card-payment.ts'

// Fixed, operator-enabled synthetic claim. Never derive an identity from
// an amount, date, selected account, or data sent by the browser.
const scope = {
  checkingAccountId: 'fictional-checking', transferId: 'PER102_FIXTURE_PAYOFF', cutoff: '2036-02-10',
}
const planned = { id:'planned-payment', date:'2036-02-11', kind:'payment', amount:2013n }

export async function cardPayoffSummary(db, cutoff, through, approvedBalance) {
  if (cutoff !== scope.cutoff || approvedBalance === null) return null
  const member = await readApprovedPayoffMembership(db, scope)
  if (member.status !== 'confirmed' || member.checkingBaseline.balance.toString() !== approvedBalance) return null
  try {
    const opening = member.checkingBaseline.balance
    const input = {
      checkingBaseline: member.checkingBaseline,
      postedTransfers: [member.postedTransfer],
      confirmedLinks: [{movementId:'statement-payment', transferId:scope.transferId}],
      cardPeriod: {currency:'USD', openingDate:'2036-02-01', through:cutoff, checkingReserve:1000n,
        cards:[{id:'card', openingDebt:12003n, limit:30000n, reportDate:cutoff, movements:[
          {id:'statement-purchase', date:'2036-02-04', kind:'purchase', amount:3749n},
          {id:'statement-payment', date:scope.cutoff, kind:'payment', amount:6007n},
          planned,
        ]}]},
    }
    const atClose = projectCardsWithBookedPayment(input)
    const projected = projectCardsWithBookedPayment({...input, cardPeriod:{...input.cardPeriod, through}})
    return {cutoff, through, bookedDate:member.postedTransfer.effective,
      bookedDelta:(-member.postedTransfer.amount).toString(), opening:opening.toString(),
      openingDebt:atClose.cards[0].closingDebt.toString(),
      projectedCash:projected.checking.toString(), projectedDebt:projected.cards[0].closingDebt.toString(),
      planned:through >= planned.date ? {date:planned.date, delta:(-planned.amount).toString()} : null}
  } catch {
    return null // No partial evidence or internal identifiers.
  }
}
