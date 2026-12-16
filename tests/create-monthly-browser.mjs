import { spawn, execFileSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'

const sql = query => execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
  '-p',process.env.SCHEDULE_DB_PORT || '5432','-U','postgres','-d','easywind_synthetic','-c',query],
  {encoding:'utf8',env:{...process.env,PGPASSWORD:'disposable-ci-only'},stdio:['ignore','pipe','ignore']}).trim()
const browser = await chromium.launch()
const apps = []
async function start(create) {
  const app = spawn(process.execPath,['local-register/server.mjs'],{
    env:{...process.env,SCHEDULE_APP_PORT:'0',SCHEDULE_MONTHLY_REHEARSAL:'1',
      SCHEDULE_MONTHLY_CREATE_REHEARSAL:create},stdio:['ignore','pipe','ignore']})
  apps.push(app)
  return String((await once(app.stdout,'data',{signal:AbortSignal.timeout(5000)}))[0]).trim()
}
const stable = () => sql(`SELECT jsonb_build_array(
  (SELECT jsonb_agg(to_jsonb(s) ORDER BY account,id) FROM scheduled_entries s),
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY to_jsonb(p)::text) FROM postings p),
  (SELECT jsonb_agg(to_jsonb(c) ORDER BY to_jsonb(c)::text) FROM statement_close_provenance c))`)
const count = () => Number(sql("SELECT count(*) FROM monthly_checking_debits"))
const apply = async page => {
  await page.getByLabel('Statement close date').fill('2033-12-31')
  await page.getByLabel('Forecast end date').fill('2034-03-31')
  await page.getByRole('button',{name:'Apply date range'}).click()
}
let stage = 'setup'
let series
try {
  console.log(JSON.stringify({revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    os:process.platform,node:process.version,chromium:browser.version(),
    postgres:sql('SHOW server_version')}))
  const baseline = stable()
  const original = count()
  const page = await browser.newPage()
  const base = await start('1')
  const notice = text => page.locator('#monthly-create [role=status]').filter({hasText:text}).waitFor()
  const post = (path, payload) => page.evaluate(async ([path,data]) =>
    (await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).status,
  [path,payload])
  await page.goto(base)
  await apply(page)
  await page.locator('#entries [data-monthly-occurrence]').first().waitFor()
  const forecast = await page.locator('#forecast').textContent()
  await page.getByLabel('First bill date').fill('2034-01-31')
  await page.getByLabel('Repeat through').fill('2034-04-29')
  await page.getByLabel('Debit in signed cents').fill('-1027')
  stage = 'preview'
  await page.getByRole('button',{name:'Preview monthly bill'}).click()
  await notice('Estimate: -$10.27 per month. First 2034-01-31; last 2034-03-31. Not saved.')
  assert.equal(count(),original)
  assert.equal(await page.locator('#forecast').textContent(),forecast)
  console.log('Form preview bounded April 29 to last occurrence March 31 and left storage and forecast unchanged.')
  stage = 'save committed but response lost'
  await page.route('**/scheduled/monthly',async route => {
    series = route.request().postDataJSON()
    const response = await route.fetch()
    if (response.status() !== 200) await route.fulfill({response})
    else await route.abort()
  },{times:1})
  await page.getByRole('button',{name:'Save monthly bill'}).click()
  await notice('Monthly save not confirmed')
  assert.equal(count(),original+1)
  await page.reload()
  await page.getByRole('button',{name:'Retry same monthly save'}).click()
  await notice('Monthly bill saved.')
  const verify = async current => {
    const final = '-$360,287,970,188,693.54'
    const summary = current.locator('#forecast').filter({hasText:'Ending '+final+' · Low '+final})
    await summary.waitFor()
    const rows = await current.locator('#entries tr[data-source-id]').evaluateAll(rs =>
      rs.map(r=>[JSON.parse(r.dataset.sourceId),r.cells[0].textContent,r.cells[3].textContent]))
    const recurring = rows.filter(([id])=>id[0] === 'monthly-checking' && id[2] === series.id)
    assert.deepEqual(recurring.map(([,day,amount])=>[day,amount]),
      ['2034-01-31','2034-02-28','2034-03-31'].map(day=>[day,'-$10.27']))
    assert.ok(rows.some(([id,day]) => id[0] === 'manual-scheduled' && day === '2034-01-31'))
  }
  stage = 'exact forecast and persistence'
  await verify(page)
  assert.equal(count(),original+1)
  apps.at(-1).kill()
  const reopened = await browser.newPage()
  await reopened.goto(await start('1'))
  await apply(reopened)
  await verify(reopened)
  console.log('Lost response after commit retried with same-tab reload and saved one series; fresh app and browser show Jan 31, Feb 28, Mar 31, with separate Jan 31 manual row and exact ending/low.')
  stage = 'refusal and guarded failures'
  await page.goto(await start('1'))
  assert.equal(await post('/scheduled/monthly',series),200)
  assert.equal(await post('/scheduled/monthly',{...series,delta:'-999'}),409)
  assert.equal(await post('/scheduled/monthly',{...series,account:'other'}),400)
  assert.equal(await post('/scheduled/monthly',{...series,start:'2034-02-30'}),400)
  assert.equal(await post('/scheduled/monthly',{...series,delta:'1'}),400)
  assert.equal(await post('/scheduled/monthly',{...series,end:'2035-04-30'}),400)
  assert.equal(await post('/scheduled/monthly',{...series,id:'8c523375-7aa6-4deb-aa9f-39b0dbf060ac'}),400)
  const canary = 'bill-7ca6d131-1558-4ad9-ab95-222451cc94d5'
  sql('ALTER TABLE monthly_checking_debits ADD CONSTRAINT per95_fail CHECK (delta <> -91870421)')
  try {
    assert.equal(await post('/scheduled/monthly',{...series,id:canary,delta:'-91870421'}),503)
  } finally {
    sql('ALTER TABLE monthly_checking_debits DROP CONSTRAINT per95_fail')
  }
  const container = process.env.MONTHLY_PG_CONTAINER
  if (container) {
    // docker logs combines streams only when the shell explicitly redirects;
    // inspect that combined output below without printing it.
    const combined = execFileSync('sh',['-c','docker logs "$1" 2>&1','sh',container],{encoding:'utf8'})
    assert.ok(!combined.includes(canary))
    assert.ok(!combined.includes(series.id))
  }
  assert.equal(count(),original+1)
  assert.equal(stable(),baseline)
  console.log('Replay, conflict, invalid inputs and forced DB rejection left one series; manual entries, postings and close provenance unchanged; PostgreSQL logs checked without printing raw output.')
  stage = 'flag-off denial'
  await page.goto(await start('0'))
  assert.equal(await page.locator('#monthly-create').count(),0)
  assert.equal(await post('/scheduled/monthly',series),404)
  assert.equal(await post('/scheduled/monthly/preview',{start:series.start,end:series.end,delta:series.delta}),404)
  await page.goto(pathToFileURL(process.cwd()+'/web/index.html').href)
  assert.equal(await page.locator('#monthly-create').count(),0)
  console.log('Creation flag off: both routes 404 and no form; static demo also has no form.')
} catch {
  console.error('Monthly bill Chromium verification failed: '+stage)
  process.exitCode = 1
} finally {
  await browser.close()
  for (const app of apps) app.kill()
}
