const fixture = document.querySelector('#fixture')
const result = document.querySelector('#result')
const period = document.querySelector('#period')
const opening = document.querySelector('#opening')
const closing = document.querySelector('#closing')
const expected = document.querySelector('#expected')
const discrepancy = document.querySelector('#discrepancy')
const groupDollars = new Intl.NumberFormat('en-US')

function formatUsdCents(cents) {
  const negative = cents.startsWith('-')
  const digits = (negative ? cents.slice(1) : cents).padStart(3, '0')
  const dollars = groupDollars.format(BigInt(digits.slice(0, -2)))
  return `${negative ? '-' : ''}$${dollars}.${digits.slice(-2)}`
}

function renderPreview() {
  const report = workbookPreviewSnapshots[fixture.value]
  period.textContent = String(report.year)
  opening.textContent = formatUsdCents(report.openingMinor)
  closing.textContent = formatUsdCents(report.closingMinor)
  expected.textContent = formatUsdCents(report.nextOpeningMinor)
  discrepancy.textContent = formatUsdCents(report.discrepancyMinor)

  const isBalanced = report.discrepancyMinor === '0'
  result.dataset.state = isBalanced ? 'balanced' : 'discrepant'
  result.textContent = isBalanced
    ? 'Reconciled. The closing balance matches the expected next opening.'
    : 'Not reconciled. The closing balance differs from the expected next opening.'
}

fixture.addEventListener('change', renderPreview)
fixture.disabled = false
renderPreview()
