;(async () => {
  const response = await fetch('/statement-rehearsal')
  if (!response.ok) return
  const {choices} = await response.json()
  const find = id => document.getElementById(id)
  const form = find('rehearsal-form')
  const result = find('rehearsal-result')
  const commit = find('rehearsal-commit')
  const open = find('rehearsal-open')
  const preview = form.querySelector('button')
  const values = () => Object.fromEntries(new FormData(form))
  let matched = null
  let busy = false
  const select = find('rehearsal-fixture')
  for (const {id, label} of choices) select.add(new Option(label, id))
  function clearPreview() {
    matched = null
    commit.disabled = true
    result.textContent = ''
    open.hidden = true
    open.removeAttribute('href')
  }
  function showChoice() {
    const {fixture, rows} = choices.find(({id}) => id === select.value)
    clearPreview()
    find('rehearsal-period').textContent = fixture.account + ' · ' + fixture.start + ' through ' + fixture.end +
      ' · Independent fictional statement: opening $' + fixture.opening + ', closing $' + fixture.closing
    const list = find('rehearsal-rows')
    list.replaceChildren()
    for (const [,day,,description,cents] of rows) {
      const item = document.createElement('li')
      item.textContent = day + ' · ' + description + ' · ' + cents + '¢'
      list.append(item)
    }
    form.elements.opening.value = fixture.opening
    form.elements.closing.value = fixture.closing
  }
  showChoice()
  select.onchange = showChoice
  form.oninput = clearPreview
  const request = async (mode, data) => {
    const response = await fetch('/statement-rehearsal/' + mode, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
    })
    const reply = await response.json()
    if (!response.ok) throw new Error(reply.error)
    return reply
  }
  function lock(value) {
    busy = value
    select.disabled = preview.disabled = form.elements.opening.disabled = form.elements.closing.disabled = value
    commit.disabled = value || !matched
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (busy) return
    matched = null
    const data = values()
    lock(true)
    try {
      const reply = await request('preview', data)
      result.textContent = 'Calculated closing: ' + reply.calculated + '¢. Discrepancy: ' +
        reply.discrepancy + '¢. ' + (reply.discrepancy === '0' ? 'Ready to commit.' : 'Statement does not reconcile.') +
        ' Nothing saved.'
      if (reply.discrepancy === '0') matched = data
    } catch (error) {
      result.textContent = error.message
    } finally { lock(false) }
  }
  commit.onclick = async () => {
    if (busy || !matched) return
    lock(true)
    try {
      const receipt = await request('commit', matched)
      result.textContent = receipt.result === 'accepted' ? 'Fictional statement committed.' : 'Already committed. No duplicate rows.'
      open.href = '/?statement=' + encodeURIComponent(receipt.end)
      open.hidden = false
    } catch {
      result.textContent = 'Commit not confirmed. Reopen the register to check, or retry the same statement.'
    } finally { lock(false) }
  }
  find('statement-rehearsal').hidden = false
})().catch(() => {})
