import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { chromium } from 'playwright'

const sql = query => execFileSync('psql', ['-XAtw', '-v','ON_ERROR_STOP=1', '-h','127.0.0.1',
  '-p', process.env.SCHEDULE_DB_PORT || '5432', '-U','postgres', '-d','easywind_synthetic', '-c', query],
  {encoding:'utf8', env:{...process.env, PGPASSWORD:'disposable-ci-only'}, stdio:['ignore','pipe','ignore']}).trim()
const cents = 9007199254740993n
const expected = n => {
  const magnitude = n < 0n ? -n : n
  return (n < 0n ? '-' : '') + '$' + (magnitude / 100n).toLocaleString('en-US') +
    '.' + String(magnitude % 100n).padStart(2, '0')
}
const browser = await chromium.launch()
const page = await browser.newPage()
const apps = []
async function start(flag, skip = '1') {
  const app = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{...process.env, SCHEDULE_APP_PORT:'0', SCHEDULE_MONTHLY_REHEARSAL:flag, SCHEDULE_MONTHLY_SKIP_REHEARSAL:skip}, stdio:['ignore','pipe','ignore']})
  apps.push(app)
  const [line] = await once(app.stdout,'data', {signal:AbortSignal.timeout(5000)})
  return String(line).trim()
}
const wait = (selector, value) => page.locator(selector).filter({hasText:value}).waitFor({timeout:10000})
const monthlyRows = page.locator('#entries tr[data-monthly-occurrence]')
async function apply(end) {
  await page.getByLabel('Statement close date').fill('2033-12-31')
  await page.getByLabel('Forecast end date').fill(end)
  await page.getByRole('button',{name:'Apply date range'}).click()
}
async function exact(value) {
  const formatted = expected(value)
  const message = 'Ending ' + formatted + ' · Low ' + formatted + ' · Overdraft'
  await wait('#forecast', message)
  assert.equal(await page.locator('#forecast').textContent(), message)
}

const unchanged = () => sql(`SELECT json_build_array(
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM monthly_checking_debits t),
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM scheduled_entries t),
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM postings t),
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM statement_close_provenance t),
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM scheduled_create_receipts t),
  (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text) FROM check_intent t)
)`)
const id = ['monthly-checking','fictional-checking','monthly-bill','2034-02-28']
const path = '/scheduled/monthly/occurrence'
const payload = {id, expected:false, skipped:true, statement:'2033-12-31', end:'2034-03-31'}
const put = async (target, values, origin = new URL(target.url()).origin) =>
  (await target.request.put(new URL(path,target.url()).href,
    {headers:{origin}, data:values})).status()
const full = 100000n - 2301n - 4n*cents
const feb = target => target.locator('tr[data-monthly-occurrence]').filter({has:target.getByText('2034-02-28',{exact:true})})
let stage = 'setup'
try {
  console.log(JSON.stringify({revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    os: process.platform, node:process.version, chromium:browser.version()}))
  const origin = await start('1')
  // Move the synthetic manual lookalike to the exact month being skipped.
  // Restore the shared fixture before the following workflow step.
  sql("UPDATE scheduled_entries SET effective='2034-02-28' WHERE account='fictional-checking' AND id='monthly-bill'")
  const baseline = unchanged()
  await page.goto(origin)
  await wait('#opening-status','Fictional sample opening')
  assert.equal(await monthlyRows.count(),0)
  await apply('2034-03-31')
  await exact(full)
  const originalRows = await monthlyRows.evaluateAll(rows => rows.map(row =>
    [row.dataset.sourceId,row.cells[0].textContent,row.cells[3].textContent]))
  assert.deepEqual(originalRows.map(row => row[1]),['2034-01-31','2034-02-28','2034-03-31'])
  const manual = page.locator('tr[data-source-id]').filter({has:page.getByRole('button',{name:/^Edit /})})
  const manualKeys = await manual.evaluateAll(rows => rows.map(row => row.dataset.sourceId))
  const manualKey = JSON.stringify(['manual-scheduled','monthly-bill'])
  assert.ok(manualKeys.includes(manualKey))
  const manualFeb = page.locator('tr[data-source-id]').filter({has:page.getByRole('button',{name:'Edit Monthly debit: monthly-bill',exact:true})})
  assert.equal(await manualFeb.locator('td').first().textContent(),'2034-02-28')

  stage = 'refusals then lost response after durable skip'
  assert.equal(await put(page, {...payload,id:[id[0],'other-account',...id.slice(2)]}),400)
  assert.equal(await put(page, {...payload,id:[...id.slice(0,3),'2034-02-27']}),409)
  assert.equal(await put(page, {...payload,expected:'false'}),400)
  assert.equal(await put(page, payload, 'http://127.0.0.1:1'),403)
  assert.equal(sql('SELECT count(*) FROM monthly_checking_occurrence_skips'),'0')
  let writes = 0
  await page.route('**' + path, async route => {
    writes++
    assert.equal((await route.fetch()).status(),200)
    await route.abort()
  })
  await feb(page).getByRole('button',{name:/^Skip month/}).click()
  await wait('#status','Change not confirmed')
  await exact(full + cents)
  assert.equal(writes,1)
  await page.unroute('**' + path)
  assert.equal(await feb(page).locator('td:nth-child(5)').textContent(),'—')
  assert.equal(await manualFeb.locator('td:nth-child(5)').textContent(),expected(100000n - 2301n - 2n*cents))
  assert.ok(await feb(page).getByRole('button',{name:/^Restore month/}).isVisible())
  assert.deepEqual(await monthlyRows.evaluateAll(rows => rows.map(row =>
    [row.dataset.sourceId,row.cells[0].textContent,row.cells[3].textContent])),originalRows)
  assert.equal(await put(page,payload),409)

  stage = 'fresh app/browser and explicit restore'
  const freshOrigin = await start('1')
  const freshPage = await browser.newPage()
  await freshPage.goto(freshOrigin + new URL(page.url()).search)
  await freshPage.locator('#forecast').filter({hasText:'Ending ' + expected(full + cents)}).waitFor({timeout:10000})
  await feb(freshPage).getByRole('button',{name:/^Restore month/}).click()
  await freshPage.locator('#status').filter({hasText:'Bill month restored.'}).waitFor({timeout:10000})
  assert.equal(await freshPage.locator('#forecast').textContent(),
    'Ending ' + expected(full) + ' · Low ' + expected(full) + ' · Overdraft')
  assert.equal(await put(freshPage,{...payload,expected:true,skipped:false}),409)
  assert.equal(sql('SELECT skipped FROM monthly_checking_occurrence_skips'),'f')
  assert.equal(unchanged(),baseline)

  stage = 'opt-in overflow, flag off and log guard'
  sql("INSERT INTO monthly_checking_debits SELECT 'fictional-checking','overflow-' || n,'2034-03-01','2034-03-01',-1 FROM generate_series(1,254) n")
  await apply('2034-03-31')
  await wait('#forecast','Projection withheld: too many saved monthly debits.')
  assert.equal(await monthlyRows.count(),0)
  assert.equal(await put(page,payload),409)
  sql("DELETE FROM monthly_checking_debits WHERE account = 'fictional-checking' AND series_id LIKE 'overflow-%'")
  assert.equal(unchanged(),baseline)
  const off = await start('1','0')
  await page.goto(off + new URL(freshPage.url()).search)
  await exact(full)
  assert.equal(await monthlyRows.getByRole('button').count(),0)
  assert.equal(await put(page,payload),404)
  const container = process.env.MONTHLY_PG_CONTAINER
  assert.ok(container)
  const logs = spawnSync('docker',['logs',container],{encoding:'utf8'})
  assert.equal(logs.status,0)
  assert.equal(/9007199254740993|monthly-bill|set_monthly_checking_occurrence_skip|SELECT CASE WHEN EXISTS/.test(logs.stdout + logs.stderr),false)
  console.log('Passed fixture-only skip/refetch without replay, stale and malformed refusals, exact original and restored forecasts, fresh persistence, unchanged ledger and private logs.')
} catch {
  console.error('Monthly skip Chromium verification failed: ' + stage)
  process.exitCode = 1
} finally {
  sql("UPDATE scheduled_entries SET effective='2034-01-31' WHERE account='fictional-checking' AND id='monthly-bill'")
  await browser.close()
  for (const app of apps) app.kill()
}
