import type { normalizeWorksheet } from './workbook-import.js'

type Entries = ReturnType<typeof normalizeWorksheet>['entries']
interface Ledger {
  query<T>(sql: string, params: string[]): Promise<{ rows: T[] }>
}

export async function persistWorkbook(
  db: { transaction<T>(work: (tx: Ledger) => Promise<T>): Promise<T> },
  workbook: string,
  entries: readonly Entries[number][]
) {
  if (!workbook.trim()) throw RangeError('Expected stable workbook identity')
  return db.transaction(async tx => {
    let inserted = 0
    for (const { source, account, date, description, amountMinor } of entries) {
      const values = [workbook, source.sheet, String(source.row), account, date, description, String(amountMinor)]
      const added = await tx.query(`
        INSERT INTO workbook_entries(workbook,sheet,source_row,account,effective,description,delta)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (workbook,sheet,source_row) DO NOTHING RETURNING source_row
      `, values)
      if (added.rows.length) {
        inserted++
        continue
      }
      const same = await tx.query(`
        SELECT 1 FROM workbook_entries WHERE workbook=$1 AND sheet=$2 AND source_row=$3
          AND account=$4 AND effective=$5 AND description=$6 AND delta=$7
      `, values)
      if (!same.rows.length) throw Error('Workbook source row conflicts with stored entry')
    }
    return { inserted, unchanged: entries.length - inserted }
  })
}

// Reconstruct the calendar year from the last verified checkpoint before it.
// The next workbook opening is an independent assertion, never a ledger adjustment.
export async function reconcileWorkbookYear(
  db: Ledger, account: string, year: number, nextOpeningMinor: bigint
) {
  if (!Number.isInteger(year) || year < 1 || year > 9999) throw RangeError('Expected calendar year')
  const result = await db.query<{ opening: string, closing: string }>(`
    WITH anchor AS (
      SELECT through_day,balance FROM checkpoints
      WHERE account=$1 AND NOT needs_review AND through_day < make_date($2,1,1)
      ORDER BY through_day DESC LIMIT 1
    )
    SELECT (balance + coalesce(sum(delta) FILTER (WHERE effective < make_date($2,1,1)),0))::text AS opening,
           (balance + coalesce(sum(delta),0))::text AS closing
    FROM anchor LEFT JOIN postings ON account=$1 AND effective > through_day
      AND effective <= make_date($2,12,31)
    GROUP BY through_day,balance
  `, [account, String(year)])
  const balances = result.rows[0]
  if (!balances) throw Error('Annual reconciliation requires a verified opening checkpoint')
  return {
    account, year, openingMinor: balances.opening, closingMinor: balances.closing,
    nextOpeningMinor: String(nextOpeningMinor),
    discrepancyMinor: String(BigInt(balances.closing) - nextOpeningMinor)
  }
}
