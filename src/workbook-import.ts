type Layout = 'register' | 'cashbook'

interface Entry {
  date: string
  amountMinor: bigint
  account: string
  description: string
  source: { sheet: string, row: number }
}

function canonicalDate(value: string, layout: Layout) {
  const match = layout === 'register'
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    : /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  if (!match) return
  const iso = layout === 'register' ? value : `${match[3]}-${match[1]}-${match[2]}`
  const day = new Date(iso + 'T00:00:00Z')
  if (Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === iso) return iso
}

function minorUnits(value: string, signed: boolean) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value)
  if (!match || (!signed && match[1])) return
  const magnitude = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'))
  return match[1] ? -magnitude : magnitude
}

// Row 1 holds headings. Register columns: ISO date, account, description, signed amount.
// Cashbook columns: MM/DD/YYYY, description, account, money out, money in.
export function normalizeWorksheet(layout: Layout, sheet: string, rows: readonly unknown[]) {
  if (layout !== 'register' && layout !== 'cashbook') throw RangeError('Unknown worksheet layout')
  if (!sheet.trim()) throw RangeError('Expected worksheet identity')
  const entries: Entry[] = []
  const diagnostics: { source: Entry['source'], field: string }[] = []
  const register = layout === 'register'
  for (const [index, row] of rows.entries()) {
    const source = { sheet, row: index + 2 }
    if (!Array.isArray(row) || row.length !== (register ? 4 : 5) ||
        !Array.from(row).every(cell => typeof cell === 'string')) {
      diagnostics.push({ source, field: 'columns' })
      continue
    }
    const cells = row.map(cell => cell.trim())
    const date = canonicalDate(cells[0], layout)
    const account = cells[register ? 1 : 2]
    const description = cells[register ? 2 : 1]
    let amountMinor: bigint | undefined
    if (register) {
      amountMinor = minorUnits(cells[3], true)
    } else if (Boolean(cells[3]) !== Boolean(cells[4])) {
      const amount = minorUnits(cells[3] || cells[4], false)
      if (amount !== undefined) amountMinor = cells[3] ? -amount : amount
    }
    if (!date) diagnostics.push({ source, field: 'date' })
    if (!account) diagnostics.push({ source, field: 'account' })
    if (!description) diagnostics.push({ source, field: 'description' })
    if (amountMinor === undefined) diagnostics.push({ source, field: 'amount' })
    if (date && account && description && amountMinor !== undefined)
      entries.push({ date, amountMinor, account, description, source })
  }
  entries.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.source.row - b.source.row)
  return { entries, diagnostics }
}
