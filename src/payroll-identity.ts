type Role = 'checking' | 'reserve'
type Kind = 'posted' | 'plan'
type Link = Readonly<{ kind: Kind; key: string }>
type Portion<R extends Role> = Readonly<{
  portionId: string
  role: R
  accountId: string
  link: Link
}>
type PayEvent = Readonly<{
  payEventId: string
  date: string
  // Explicit declaration of the unchanged payroll model's two output slots.
  portions: readonly [Portion<'checking'>, Portion<'reserve'>]
}>
type Scope = Readonly<{
  checkpointId: string
  checkingAccountId: string
  reserveAccountId: string
  currency: string
  periodStart: string
  cutoff: string
  through: string
}>
type Evidence = Readonly<{
  kind: Kind
  key: string
  payEventId: string
  portionId: string
  role: Role
  accountId: string
  currency: string
  date: string
  cents: bigint
}>
type Membership = Readonly<{
  checkpointId: string
  accountId: string
  currency: string
  periodStart: string
  cutoff: string
  postedKey: string
  payEventId: string
  portionId: string
  date: string
  cents: bigint
}>
type Input = Readonly<{
  scope: Scope
  // Exact unchanged projectPayroll output, ordered alongside the declarations.
  checks: readonly Readonly<{ date: string; deposits: readonly number[] }>[]
  events: readonly PayEvent[]
  canonical: readonly Evidence[]
  bookedChecking: readonly Membership[]
}>
type Result =
  | { status: 'unverified' }
  | {
    status: 'verified'
    linked: readonly Evidence[]
    futureChecking: readonly (Evidence & { kind: 'plan'; role: 'checking' })[]
  }

const id = (s: string) => typeof s === 'string' && s.length > 0 &&
  s.trim() === s && !s.includes('\0')
function day(s: string) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s) || s.startsWith('0000')) return false
  const d = new Date(s + 'T00:00:00Z')
  return Number.isFinite(+d) && d.toISOString().slice(0, 10) === s
}

/**
 * Pure fictional reconciliation only. The caller must independently derive
 * canonical rows and posted membership from the same approved snapshot.
 * A matching date alone cannot establish membership; no balances are changed
 * here. This deliberately supports only an explicit two-way split in a bounded
 * statement/future window and never emits a posted or reserve contribution.
 */
export function reconcilePayrollIdentity(input: Input): Result {
  const { scope, checks, events, canonical, bookedChecking } = input
  const unverified: Result = { status: 'unverified' }
  if (![scope.checkpointId, scope.checkingAccountId, scope.reserveAccountId].every(id) ||
      scope.checkingAccountId === scope.reserveAccountId ||
      typeof scope.currency !== 'string' || !/^[A-Z]{3}$/.test(scope.currency) ||
      ![scope.periodStart, scope.cutoff, scope.through].every(day) ||
      scope.periodStart > scope.cutoff || scope.cutoff >= scope.through ||
      !checks.length || checks.length !== events.length) return unverified

  const seenEvents = new Set<string>()
  const seenPortions = new Set<string>()
  const seenPostedKeys = new Set<string>()
  const seenPlanKeys = new Set<string>()
  const linked: Evidence[] = []
  const futureChecking: (Evidence & { kind: 'plan'; role: 'checking' })[] = []
  let previousDate = ''
  for (const [index, event] of events.entries()) {
    const check = checks[index]
    if (!id(event.payEventId) || seenEvents.has(event.payEventId) ||
        !day(event.date) || event.date <= previousDate || event.date !== check.date ||
        event.date < scope.periodStart || event.date > scope.through ||
        check.deposits.length !== 2 || event.portions.length !== 2) return unverified
    seenEvents.add(event.payEventId)
    previousDate = event.date

    for (const [slot, portion] of event.portions.entries()) {
      const role = slot === 0 ? 'checking' : 'reserve'
      const accountId = role === 'checking' ? scope.checkingAccountId : scope.reserveAccountId
      const kind = event.date <= scope.cutoff ? 'posted' : 'plan'
      const keys = kind === 'posted' ? seenPostedKeys : seenPlanKeys
      const { key } = portion.link
      const value = check.deposits[slot]
      if (portion.role !== role || portion.accountId !== accountId ||
          !id(portion.portionId) || seenPortions.has(portion.portionId) ||
          portion.link.kind !== kind || !id(key) || keys.has(key) ||
          !Number.isSafeInteger(value) || value < 0) return unverified
      seenPortions.add(portion.portionId)
      keys.add(key)
      const cents = BigInt(value)
      // A second row claiming the portion, event/role, or selected key is
      // ambiguous even when one candidate agrees or the duplicate is exact.
      const candidates = canonical.filter(row => row.portionId === portion.portionId ||
        (row.payEventId === event.payEventId && row.role === role) ||
        (row.kind === kind && row.key === key))
      const row = candidates[0]
      if (candidates.length !== 1 || row.key !== key || row.kind !== kind ||
          row.payEventId !== event.payEventId || row.portionId !== portion.portionId ||
          row.role !== role || row.accountId !== accountId || row.currency !== scope.currency ||
          row.date !== event.date || row.cents !== cents) return unverified

      const proof = bookedChecking.filter(p => p.portionId === portion.portionId ||
        (kind === 'posted' && p.postedKey === key))
      if (kind === 'posted' && role === 'checking') {
        const member = proof[0]
        if (proof.length !== 1 || member.checkpointId !== scope.checkpointId ||
            member.accountId !== accountId || member.currency !== scope.currency ||
            member.periodStart !== scope.periodStart || member.cutoff !== scope.cutoff ||
            member.postedKey !== key || member.payEventId !== event.payEventId ||
            member.portionId !== portion.portionId || member.date !== event.date ||
            member.cents !== cents) return unverified
      } else if (proof.length) return unverified

      const binding: Evidence = { kind, key, payEventId: event.payEventId, portionId: portion.portionId,
        role, accountId, currency: scope.currency, date: event.date, cents }
      linked.push(binding)
      if (kind === 'plan' && role === 'checking') {
        futureChecking.push({ ...binding, kind, role })
      }
    }
  }
  return { status: 'verified', linked, futureChecking }
}
