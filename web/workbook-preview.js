(() => {
  const fixture = document.querySelector('#fixture')
  const result = document.querySelector('#result')
  const period = document.querySelector('#period')
  const opening = document.querySelector('#opening')
  const closing = document.querySelector('#closing')
  const expected = document.querySelector('#expected')
  const discrepancy = document.querySelector('#discrepancy')

  function renderPreview() {
    if (!Object.hasOwn(workbookPreviewSnapshots, fixture.value)) {
      for (const field of [period, opening, closing, expected, discrepancy]) field.textContent = ''
      delete result.dataset.state
      result.textContent = 'Choose a bundled workbook sample.'
      return
    }
    const report = workbookPreviewSnapshots[fixture.value]
    period.textContent = String(report.year)
    opening.textContent = formatExactUsdCents(report.openingMinor)
    closing.textContent = formatExactUsdCents(report.closingMinor)
    expected.textContent = formatExactUsdCents(report.nextOpeningMinor)
    discrepancy.textContent = formatExactUsdCents(report.discrepancyMinor)

    const isBalanced = report.discrepancyMinor === '0'
    result.dataset.state = isBalanced ? 'balanced' : 'discrepant'
    result.textContent = isBalanced
      ? 'Reconciled. The closing balance matches the expected next opening.'
      : 'Not reconciled. The closing balance differs from the expected next opening.'
  }

  fixture.addEventListener('change', renderPreview)
  fixture.disabled = false
  renderPreview()
})()
