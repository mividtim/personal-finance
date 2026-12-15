export interface Transfer {
  id: string
  source: string
  target: string
  currency: string
  amount: bigint
  effective: string
}

export async function recordTransfer(
  db: { query(sql: string, params: string[]): Promise<unknown> },
  transfer: Transfer
) {
  const {id, source, target, currency, amount, effective} = transfer
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effective)) throw RangeError('Expected ISO date')
  if (typeof amount !== 'bigint' || amount <= 0n) throw RangeError('Expected positive minor units')
  await db.query(
    'INSERT INTO transfers(id,source_id,target_id,currency,amount,effective) VALUES ($1,$2,$3,$4,$5,$6)',
    [id,source,target,currency,amount.toString(),effective]
  )
}
