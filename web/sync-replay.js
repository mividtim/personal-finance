(() => {
  const snapshot = JSON.parse(document.getElementById('replay-snapshot').textContent)
  const titles = {
    replacement: 'Linked pending replacement',
    ambiguous: 'Ambiguous fallback match'
  }

  function element(tag, text) {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }

  function observations(events, showCounted) {
    const wrapper = element('div')
    wrapper.className = 'table-scroll'
    wrapper.tabIndex = 0
    wrapper.setAttribute('role', 'region')
    wrapper.setAttribute('aria-label', showCounted ? 'Finalized posting amounts' : 'Observed transaction amounts')
    const table = wrapper.appendChild(element('table'))
    const headings = table.createTHead().insertRow()
    const labels = ['Event', 'Transaction', 'Source', 'Account', 'Observed amount (minor units)']
    if (showCounted) labels.push('Counted amount (minor units)')
    for (const label of labels) {
      const heading = headings.appendChild(element('th', label))
      heading.scope = 'col'
    }

    const body = table.createTBody()
    for (const event of events) {
      const row = body.insertRow()
      const eventLabel = event.id + ' · ' + event.kind
      const amount = event.minorUnits + ' ' + event.currency
      const cells = [eventLabel, event.label, event.source, event.account, amount]
      if (showCounted) cells.push(amount)
      for (const [index, value] of cells.entries()) {
        const cell = row.appendChild(element('td', value))
        if (index >= 4) cell.className = 'amount'
      }
    }
    return wrapper
  }

  function outcome(section, title, events, emptyText, showCounted = false) {
    const article = section.appendChild(element('article'))
    article.appendChild(element('h3', title))
    article.appendChild(events.length ? observations(events, showCounted) : element('p', emptyText))
    return article
  }

  function render(result) {
    const section = element('section')
    const heading = section.appendChild(element('h2', titles[result.id]))
    heading.id = result.id
    section.setAttribute('aria-labelledby', heading.id)
    section.appendChild(element('p',
      result.replacements + ' pending replacements · ' + result.posted.length +
      ' finalized postings · ' + result.review.length + ' review items'))

    const totals = new Map(result.deliveries.map(event => [event.currency, 0n]))
    for (const event of result.posted) {
      totals.set(event.currency, totals.get(event.currency) + BigInt(event.minorUnits))
    }
    const cash = section.appendChild(element('p', 'Counted cash movement: ' +
      [...totals].map(([currency, amount]) => amount + ' ' + currency).join(', ') + ' (minor units)'))
    cash.className = 'cash'

    const finalized = outcome(section, 'Finalized postings', result.posted, 'No finalized postings.', true)
    for (const event of result.posted) {
      if (event.pendingId === undefined) continue
      const hold = result.deliveries.find(observed => observed.kind === 'pending' &&
        observed.source === event.source && observed.account === event.account && observed.id === event.pendingId)
      finalized.appendChild(element('p', 'Posting ' + event.id + ' replaced pending hold ' +
        hold.id + ' (observed ' + hold.minorUnits + ' ' + hold.currency + ' minor units).'))
    }

    const review = outcome(section, 'Needs review', result.review.map(item => item.posted), 'No review items.')
    for (const item of result.review) {
      const evidence = review.appendChild(element('p', item.posted.id + ' · ' + item.reason +
        ' · Candidate holds: ' + item.candidateIds.join(', ') + ' · Excluded from counted cash.'))
      evidence.className = 'review'
    }
    outcome(section, 'Pending holds', result.pending, 'No pending holds.')

    const details = section.appendChild(element('details'))
    details.appendChild(element('summary', 'Observed deliveries (' + result.deliveries.length + ', including repeats)'))
    details.appendChild(observations(result.deliveries, false))
    return section
  }

  document.getElementById('replay').replaceChildren(...snapshot.map(render))
})()
