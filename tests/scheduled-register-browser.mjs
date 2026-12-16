import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright'

const psql = query => execFileSync('psql', ['-XAtw', '-v','ON_ERROR_STOP=1', '-h','127.0.0.1',
  '-p', process.env.SCHEDULE_DB_PORT || '5432', '-U','postgres', '-d','easywind_synthetic', '-c', query],
  {encoding:'utf8', env:{...process.env, PGPASSWORD:'disposable-ci-only'}}).trim()
const start = async (port = '0') => {
  const app = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{...process.env, SCHEDULE_APP_PORT:port}, stdio:['ignore','pipe','inherit']})
  try {
    const [line] = await Promise.race([
      once(app.stdout,'data', {signal:AbortSignal.timeout(5000)}),
      once(app,'exit').then(([code]) => { throw new Error('Server exited: ' + code) })
    ])
    return {app, url: String(line).trim()}
  } catch (error) { app.kill(); throw error }
}
const stop = async app => {
  if (app.exitCode !== null || app.signalCode !== null) return
  const exit = once(app, 'exit', {signal:AbortSignal.timeout(5000)})
  app.kill()
  await exit
}
const browser = await chromium.launch()
const page = await browser.newPage()
const rows = () => page.locator('tbody tr').evaluateAll(rs =>
  rs.map(r => [...r.cells].slice(0,5).map(c => c.textContent)))
const summary = () => page.locator('#forecast').textContent()
async function save(description, date, amount, position, result = 'Saved to the database.') {
  await page.getByLabel('Description').fill(description)
  await page.getByLabel('Date', {exact:true}).fill(date)
  await page.getByLabel('Signed amount ($)').fill(amount)
  await page.getByLabel('Same-day order').fill(position)
  await page.getByRole('button', {name:/^Save/}).click()
  await page.getByRole('status').filter({hasText:result}).waitFor()
}
let server
try {
  server = await start()
  await page.goto(server.url)
  await save('Paycheck', '2034-01-16', '300.10', '10')
  await save("Internet's bill", '2034-01-16', '-600.11', '20')
  await page.getByRole('button', {name:"Edit Internet's bill"}).click()
  await save("Internet's bill", '2034-01-16', '-700.12', '5')
  await page.getByRole('button', {name:'Edit Paycheck'}).click()
  await save('Paycheck', '2034-01-15', '300.11', '9')
  assert.deepEqual((await rows()).map(r => [r[0],r[2]]), [['2034-01-15','Paycheck'], ['2034-01-16',"Internet's bill"]])
  await page.getByRole('button', {name:'Edit Paycheck'}).click()
  await save('Paycheck', '2034-01-16', '300.11', '9')
  const expected = [
    ['2034-01-16','5',"Internet's bill",'-$700.12','$299.88'],
    ['2034-01-16','9','Paycheck','$300.11','$599.99'],
  ]
  assert.deepEqual(await rows(), expected)
  const expectedSummary = 'Ending $599.99 · Low $299.88 · Below reserve'
  assert.equal(await summary(), expectedSummary)
  const otherEdit = await page.evaluate(async () => (await fetch('/scheduled', {
    method:'PUT', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:'other-only', date:'2034-01-16', delta:'1', description:'Wrong', position:'5'})
  })).status)
  assert.equal(otherEdit,503)
  assert.equal(psql("SELECT delta FROM read_scheduled_entries('fictional-other') WHERE id='other-only'"),'-999999')
  psql("ALTER TABLE scheduled_entries ADD CHECK (description <> 'Rejected by database')")
  await page.getByRole('button', {name:'Edit Paycheck'}).click()
  await save('Rejected by database', '2034-01-17', '1.00', '2', 'Save not confirmed.')
  assert.deepEqual(await rows(), expected)
  assert.equal(await summary(), expectedSummary)
  const firstPid = server.app.pid
  await stop(server.app)
  server = await start()
  assert.notEqual(server.app.pid, firstPid)
  const nextPage = await browser.newPage()
  await page.close()
  // A fresh browser context and app process are separate from the same running DB.
  const restarted = await nextPage.goto(server.url)
  assert.equal(restarted.status(), 200)
  await nextPage.getByRole('button', {name:'Edit Paycheck'}).waitFor()
  const persisted = await nextPage.locator('tbody tr').evaluateAll(rs =>
    rs.map(r => [...r.cells].slice(0,5).map(c => c.textContent)))
  assert.deepEqual(persisted, expected)
  assert.equal(await nextPage.locator('#forecast').textContent(), expectedSummary)
  const requestBodies = []
  let committed
  const dropAfterCommit = async route => {
    if (route.request().method() !== 'POST') return route.continue()
    requestBodies.push(route.request().postDataJSON())
    const resp = await route.fetch()
    assert.equal(resp.status(), 200)
    committed = await resp.json()
    await route.abort('failed')
  }
  await nextPage.route('**/scheduled', dropAfterCommit)
  await nextPage.getByLabel('Description').fill('Retry test bill')
  await nextPage.getByLabel('Date', {exact:true}).fill('2034-01-17')
  await nextPage.getByLabel('Signed amount ($)').fill('-42.01')
  await nextPage.getByRole('button', {name:'Save new entry'}).click()
  await nextPage.getByRole('status').filter({hasText:'Save not confirmed.'}).waitFor()
  assert.equal(committed.entry.delta, '-4201')
  assert.equal(await nextPage.locator('#forecast').textContent(), expectedSummary)
  assert.equal(psql("SELECT count(*) FROM read_scheduled_entries('fictional-checking')"), '3')
  assert.equal(await nextPage.getByLabel('Description').isDisabled(), true)
  await nextPage.unroute('**/scheduled', dropAfterCommit)
  const beforeRetryPid = server.app.pid
  const beforeRetryUrl = server.url
  await stop(server.app)
  server = await start(new URL(beforeRetryUrl).port)
  assert.notEqual(server.app.pid, beforeRetryPid)
  assert.equal(server.url, beforeRetryUrl)
  await nextPage.reload()
  await nextPage.getByRole('button', {name:'Edit Retry test bill'}).waitFor()
  const postCommitForecast = 'Ending $557.98 · Low $299.88 · Below reserve'
  assert.equal(await nextPage.locator('#forecast').textContent(), postCommitForecast)
  const retryResponse = nextPage.waitForResponse(r => r.url().endsWith('/scheduled') && r.request().method() === 'POST')
  await nextPage.getByRole('button', {name:'Retry same save'}).click()
  const replay = await retryResponse
  assert.deepEqual(replay.request().postDataJSON(), requestBodies[0])
  assert.deepEqual(await replay.json(), committed)
  await nextPage.getByRole('status').filter({hasText:'Saved to the database.'}).waitFor()
  const post = data => nextPage.evaluate(async data => {
    const r = await fetch('/scheduled', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(data)})
    return {status:r.status, data:await r.json()}
  }, data)
  assert.deepEqual(await post(requestBodies[0]), {status:200, data:committed})
  assert.equal((await post({...requestBodies[0], delta:'-9999'})).status, 409)
  const id = committed.entry.id
  assert.match(id, /^[a-f0-9-]{36}$/)
  assert.equal(psql(`SELECT submit_scheduled_create('fictional-other', '${id}', '2034-01-17', 10, 'Other account', 123)->'entry'->>'delta'`), '123')
  assert.deepEqual(await post(requestBodies[0]), {status:200, data:committed})
  assert.equal(psql(`SELECT delta FROM read_scheduled_entries('fictional-other') WHERE id='${id}'`), '123')
  assert.equal(psql(`SELECT delta FROM read_scheduled_entries('fictional-checking') WHERE id='${id}'`), '-4201')
  await nextPage.reload()
  await nextPage.getByRole('button', {name:'Edit Retry test bill'}).waitFor()
  assert.equal(await nextPage.locator('tbody tr').count(), 3)
  assert.equal(await nextPage.locator('#forecast').textContent(), postCommitForecast)
  assert.equal(psql("SELECT count(*) FROM read_scheduled_entries('fictional-checking')"), '3')
  await nextPage.getByRole('button', {name:'Edit Retry test bill'}).click()
  await nextPage.getByLabel('Signed amount ($)').fill('-42.02')
  await nextPage.getByRole('button', {name:'Save changes'}).click()
  await nextPage.getByRole('status').filter({hasText:'Saved to the database.'}).waitFor()
  assert.deepEqual(await post(requestBodies[0]), {status:200, data:committed})
  assert.equal(psql(`SELECT delta FROM read_scheduled_entries('fictional-checking') WHERE id='${id}'`), '-4202')
  console.log(JSON.stringify({revision:process.env.GITHUB_SHA, node:process.version, chromium:browser.version(),
    lostResponseAfterCommit:true, freshAppProcess:true, sameCreatePayload:true, conflictStatus:409,
    rowsAfterRetry:3, forecastAfterRetry:postCommitForecast, separateAccountDelta:'123',
    originalReceiptDelta:'-4201', editedRowDelta:'-4202'}))
  psql("SELECT create_scheduled_entry('fictional-checking','during-period','2034-01-14',1,'During statement',-10000)")
  psql("SELECT create_scheduled_entry('fictional-checking','on-close','2034-01-15',1,'On close date',-20000)")
  psql("SELECT create_scheduled_entry('fictional-checking','beyond-horizon','2035-01-01',1,'Beyond horizon',-99999)")
  await nextPage.reload()
  const choice = nextPage.getByLabel('Forecast opening')
  await choice.locator('option[value="2034-01-15"]').waitFor({state:'attached'})
  assert.equal(await choice.inputValue(), '')
  assert.equal(await choice.locator('option[value="2034-01-16"]').count(), 0)
  await choice.selectOption('2034-01-15')
  assert.match(await nextPage.locator('#opening-status').textContent(), /Fictional sample opening/)
  const apply = () => nextPage.getByRole('button', {name:'Apply opening'}).click()
  const opening = 'Verified statement close 2034-01-15 · Opening -$90,071,992,547,410.01 · Forecast starts 2034-01-16'
  const projection = 'Ending -$90,071,992,547,852.04 · Low -$90,071,992,548,110.13 · Overdraft'
  const waitOpening = text => nextPage.locator('#opening-status').filter({hasText:text}).waitFor()
  await apply()
  await waitOpening(opening)
  assert.equal(await nextPage.locator('#forecast').textContent(), projection)
  const scope = 'Future scheduled items only. This is not verified spendable cash. ' +
    'Scheduled entries on or before the close not included: 2. They may still be outstanding.'
  assert.equal(await nextPage.locator('#forecast-scope').isVisible(), true)
  assert.equal(await nextPage.locator('#forecast-scope').textContent(), scope)
  assert.deepEqual(await nextPage.locator('tbody tr td:nth-child(5)').allTextContents(),
    ['—','—','-$90,071,992,548,110.13','-$90,071,992,547,810.02','-$90,071,992,547,852.04'])
  const selectedUrl = new URL(nextPage.url())
  const checkpointPid = server.app.pid
  await stop(server.app)
  server = await start()
  assert.notEqual(server.app.pid, checkpointPid)
  const fresh = await browser.newPage()
  await fresh.goto(server.url + '/' + selectedUrl.search)
  await fresh.locator('#opening-status').filter({hasText:opening}).waitFor()
  assert.equal(await fresh.locator('#forecast').textContent(), projection)
  assert.equal(await fresh.locator('#forecast-scope').textContent(), scope)
  await fresh.goto(server.url + '/?statement=2034-01-16')
  await fresh.locator('#opening-status').filter({hasText:'Statement close unavailable'}).waitFor()
  assert.equal(await fresh.locator('#forecast').textContent(), '')
  await fresh.goto(server.url + '/?statement=2034-01-17')
  await fresh.locator('#opening-status').filter({hasText:'Statement close unavailable'}).waitFor()
  assert.equal(await fresh.locator('#forecast').textContent(), '')
  await fresh.goto(server.url + '/' + selectedUrl.search)
  await fresh.locator('#opening-status').filter({hasText:opening}).waitFor()
  psql("UPDATE workbook_entries SET delta=-9 WHERE workbook='fixture-statement'")
  await fresh.getByRole('button', {name:'Apply opening'}).click()
  await fresh.locator('#opening-status').filter({hasText:'Statement close needs review'}).waitFor()
  assert.equal(await fresh.locator('#forecast').textContent(), '')
  assert.equal(await fresh.locator('#forecast-scope').isVisible(), false)
  assert.deepEqual(await fresh.locator('tbody tr td:nth-child(5)').allTextContents(), Array(5).fill('—'))
  await fresh.getByLabel('Forecast opening').selectOption('')
  await fresh.getByRole('button', {name:'Apply opening'}).click()
  await fresh.locator('#opening-status').filter({hasText:'Fictional sample opening'}).waitFor()
  console.log(JSON.stringify({opening, projection, excludedThroughClose:2,
    persistedAfterRestart:true, rejectedOtherAccountAndMissing:true, invalidatedByPostingEdit:true}))
  console.log('Chromium + PostgreSQL: create/edit; cents, tied order, and forecast survived a fresh app/browser; DB rejected save retained saved state; other account excluded and unchanged.')
} finally {
  await browser.close()
  if (server) await stop(server.app)
}
