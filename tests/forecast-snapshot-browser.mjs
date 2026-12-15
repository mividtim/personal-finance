import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'

export async function checkForecastSnapshots(page) {
  await page.addScriptTag({path: fileURLToPath(new URL('../web/forecast-snapshot.js', import.meta.url))})
  const requests = []
  page.on('request', request => requests.push(request.method()))
  const result = await page.evaluate(() => {
    const hosts = [document.createElement('aside'), document.createElement('aside')]
    document.body.append(...hosts)
    const state = () => JSON.stringify({
      register: document.querySelector('#register').outerHTML,
      forecast: document.querySelector('#forecast').outerHTML,
      summary: document.querySelector('section').outerHTML,
      controls: [...document.querySelectorAll('input, select')].map(el => [el.value, el.checked]),
      local: {...localStorage}, session: {...sessionStorage}
    })
    const before = state()
    const observer = new MutationObserver(() => {})
    observer.observe(document.body, {childList: true, subtree: true, attributes: true, characterData: true})
    const inputs = [
      {opening: 15000, reserve: 10000, through: '2040-06-02', entries: [
        {date: '2040-06-02', amount: 2500}, {date: '2040-06-01', amount: -5001}
      ]},
      {opening: 4000, reserve: 3000, through: '2040-07-01', entries: [
        {date: '2040-07-01', amount: -4050}
      ]}
    ]
    const original = JSON.stringify(inputs)
    const forecasts = inputs.map(readForecast)
    const json = JSON.stringify(forecasts)
    const supplied = JSON.parse(json)
    renderForecastSnapshot(hosts[0], supplied[0])
    const first = hosts[0].innerHTML
    renderForecastSnapshot(hosts[1], supplied[1])
    const independent = first === hosts[0].innerHTML
    const second = hosts[1].innerHTML
    renderForecastSnapshot(hosts[0], supplied[0])
    const outside = observer.takeRecords().filter(change => !hosts.some(host => host.contains(change.target)))
    observer.disconnect()
    return {
      displays: hosts.map(host => ({
        summary: [...host.querySelectorAll('dd')].map(el => el.innerText),
        rows: [...host.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.innerText))
      })),
      inputsUnchanged: original === JSON.stringify(inputs) && json === JSON.stringify(supplied),
      independent: independent && second === hosts[1].innerHTML,
      stateUnchanged: state() === before, outsideMutations: outside.length
    }
  })
  assert.deepEqual(result, {
    displays: [
      {summary: ['$99.99', '-$0.01', 'Below reserve'],
        rows: [['2040-06-01', '$99.99'], ['2040-06-02', '$124.99']]},
      {summary: ['-$0.50', '-$30.50', 'Overdraft'], rows: [['2040-07-01', '-$0.50']]}
    ],
    inputsUnchanged: true, independent: true, stateUnchanged: true, outsideMutations: 0
  })
  assert.deepEqual(requests, [])
  console.log('PER-28 snapshots', JSON.stringify({...result, requests: requests.length}))
}
