import type { Transfer } from './transfers.ts'

interface EvidenceRow {
  id: string
  source: string
  target: string
  currency: string
  effective: string
  cutoff: string
  amount: string
  balance: string
}

interface MembershipDb {
  query(sql: string, params: string[]): Promise<{ rows: readonly EvidenceRow[] }>
}

type Membership =
  | { status: 'unverified' | 'unavailable' }
  | { status: 'confirmed'; postedTransfer: Transfer; checkingBaseline: {
      accountId: string; currency: string; cutoff: string; balance: bigint
      bookedTransferIds: readonly [string]
    } }

const membershipSql = `
SELECT t.id, t.source_id AS source, t.target_id AS target, t.currency,
       to_char(t.effective, 'YYYY-MM-DD') AS effective,
       to_char(c.period_end, 'YYYY-MM-DD') AS cutoff,
       t.amount::text AS amount, c.approved_balance::text AS balance
FROM read_statement_closes($1) c
JOIN transfers t ON t.source_id = $1 AND t.id = $2
JOIN accounts a ON a.id = t.source_id AND a.currency = t.currency
WHERE c.period_end = $3::date AND NOT c.needs_review
  AND t.effective BETWEEN c.period_start AND c.period_end
  AND (SELECT count(*) FROM postings p WHERE p.account = a.id AND p.id = t.id) = 1
  AND EXISTS (SELECT 1 FROM postings p WHERE p.account = a.id AND p.id = t.id
    AND p.effective = t.effective AND p.delta = -t.amount)
`

function validId(value: string) {
  return typeof value === 'string' && value.length > 0 &&
    value === value.trim() && !value.includes('\0')
}

function validDay(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false
  const parsed = new Date(value + 'T00:00:00Z')
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value
}

/**
 * Internal read; caller must already have authorized this scope and confirmed
 * the payoff's identity. Positive transfer amount is paired with the exact
 * negative source posting. The single SELECT uses one PostgreSQL snapshot;
 * evidence is for that snapshot only, not an authorization or a live lock.
 * Period opening balances do not prove membership of earlier transfers.
 */
export async function readApprovedPayoffMembership(
  db: MembershipDb,
  scope: Readonly<{ checkingAccountId: string; transferId: string; cutoff: string }>,
): Promise<Membership> {
  const { checkingAccountId, transferId, cutoff } = scope
  if (!validId(checkingAccountId) || !validId(transferId) || !validDay(cutoff)) return { status: 'unverified' }

  try {
    const { rows } = await db.query(membershipSql, [checkingAccountId, transferId, cutoff])
    // Missing, invalidated, out of scope and ambiguous all return no evidence.
    if (rows.length !== 1) return { status: 'unverified' }
    const row = rows[0]
    return {
      status: 'confirmed',
      postedTransfer: { id: row.id, source: row.source, target: row.target,
        currency: row.currency, effective: row.effective, amount: BigInt(row.amount) },
      checkingBaseline: { accountId: row.source, currency: row.currency,
        cutoff: row.cutoff, balance: BigInt(row.balance), bookedTransferIds: [row.id] },
    }
  } catch {
    // Do not return or log driver diagnostics or partial evidence.
    return { status: 'unavailable' }
  }
}
