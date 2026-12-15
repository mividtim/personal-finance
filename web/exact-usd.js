const groupDollars = new Intl.NumberFormat('en-US')

function formatExactUsdCents(cents) {
  const value = BigInt(cents)
  const negative = value < 0n
  const digits = String(negative ? -value : value).padStart(3, '0')
  const dollars = groupDollars.format(BigInt(digits.slice(0, -2)))
  return `${negative ? '-' : ''}$${dollars}.${digits.slice(-2)}`
}
