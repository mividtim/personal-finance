import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {chromium} from 'playwright'
const dbPort = process.env.SCHEDULE_DB_PORT
function sql(statement) {
  return execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
    '-p',dbPort,'-U','postgres','-d','easywind_synthetic'],
    {input:statement, encoding:'utf8',env:{...process.env,PGPASSWORD:'disposable-ci-only'},stdio:['pipe','pipe','pipe']}).trim()
}
const snapshot = () => sql(`SELECT jsonb_build_array(
  (SELECT jsonb_agg(a ORDER BY id) FROM accounts a),
  (SELECT jsonb_agg(w ORDER BY workbook,sheet,source_row) FROM workbook_entries w),
  (SELECT jsonb_agg(p ORDER BY account,id) FROM postings p),
  (SELECT jsonb_agg(c ORDER BY account,through_day) FROM checkpoints c),
  (SELECT jsonb_agg(p ORDER BY account,period_end) FROM statement_close_provenance p),
  (SELECT jsonb_agg(s ORDER BY account,id) FROM scheduled_entries s));`)
const processes = []
async function start(flag) {
  const app = spawn(process.execPath,['local-register/server.mjs'],{
    env:{PATH:process.env.PATH,SCHEDULE_DB_PORT:dbPort,SCHEDULE_APP_PORT:'0',
      SCHEDULE_PURCHASE_TIMING_REHEARSAL:flag,SCHEDULE_PURCHASE_TIMING_RESERVE_CENTS:'200000'},
    stdio:['ignore','pipe','ignore'],
  })
  processes.push(app)
  const reader = createInterface({input:app.stdout})
  const [origin] = await Promise.race([once(reader,'line',{signal:AbortSignal.timeout(12000)}),
    once(app,'exit').then(() => {throw Error('App did not start')})])
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
  return origin
}
const expected = [
  'Baseline|2034-03-10|$3,000.00|+$1,000.00|$5,000.00',
  'Earlier purchase · 2034-03-11|2034-03-11|$1,000.00|-$1,000.00|$2,600.00',
  'Later purchase · 2034-03-16|2034-04-05|$2,600.00|+$600.00|$2,600.00',
]
const close = '2034-02-28'
const end = '2034-04-05'
let browser, phase = 'startup'
try {
  const before = snapshot()
  const origin = await start('1')
  browser = await chromium.launch()
  const page = await browser.newPage()
  const writes = [], urls = []
  page.on('request',req=>{urls.push(req.url());if(req.method() !== 'GET') writes.push(req.method())})
  const panel = page.locator('#purchase-timing')
  const result = panel.getByRole('table')
  const compare = panel.getByRole('button',{name:'Compare purchase dates'})
  const field = name => panel.locator('input[name='+name+']')
  const ready = () => page.locator('#apply-opening:enabled').waitFor()
  const range = name => page.locator('#forecast-range input[name='+name+']')
  async function apply(last = end) {
    await ready()
    await range('close').fill(close)
    await range('end').fill(last)
    await page.getByRole('button',{name:'Apply date range'}).click()
    await ready()
  }
  async function supply(first = '2034-03-11',second = '2034-03-16', amount = '2000.00') {
    for (const [name,value] of Object.entries({first,second,amount,installDate:end,installment:'400'})) await field(name).fill(value)
  }
  async function contents() {
    return result.locator('tbody tr').evaluateAll(rows=>rows.map(row=>Array.from(row.cells).map(cell=>cell.textContent).join('|')))
  }
  phase = 'explicit approved close, protected baseline and exact dollars'
  await page.goto(origin + '/?statement='+close+'&end='+end)
  await ready()
  assert.equal(await compare.isDisabled(),true)
  await apply()
  assert.match(await page.locator('#opening-status').textContent(),/Opening \$4,500\.00 · Forecast starts 2034-03-01/)
  assert.match(await page.locator('#default-horizon').textContent(),/Reserve \$2,000\.00/)
  const baseline = await page.locator('#forecast').textContent()
  assert.equal(baseline,'Ending $5,000.00 · Low $3,000.00 · On target')
  assert.doesNotMatch(await page.locator('#entries').textContent(),/Other account movement|Outside range/)
  await supply()
  await compare.click()
  await result.waitFor()
  assert.deepEqual(await contents(),expected)
  assert.equal(await page.locator('#forecast').textContent(),baseline)
  phase = 'reverse order, exact large amount, and optional installment'
  await supply('2034-03-16','2034-03-11')
  assert.equal(await result.isVisible(),false)
  await compare.click()
  await result.waitFor()
  assert.deepEqual(await contents(),expected)
  await field('amount').fill('90071992547409.93')
  await compare.click()
  await result.waitFor()
  assert.match((await contents())[1], /-\$90,071,992,544,409\.93/)
  await supply()
  await field('installDate').fill('')
  await field('installment').fill('')
  await compare.click()
  await result.waitFor()
  assert.match((await contents())[2], /\$3,000\.00$/)
  phase = 'invalid ranges and amounts'
  await supply(close,'2034-03-16')
  await compare.click()
  assert.equal(await result.isVisible(),false)
  assert.match(await panel.locator('output').textContent(),/within the forecast/)
  await supply('2034-03-11','2034-03-16','2000.001')
  await compare.click()
  assert.equal(await result.isVisible(),false)
  assert.match(await panel.locator('output').textContent(),/decimal places/)
  await supply()
  await field('installDate').fill('2034-03-12')
  await compare.click()
  assert.equal(await result.isVisible(),false)
  assert.match(await panel.locator('output').textContent(),/installment/)
  await supply()
  await compare.click()
  await result.waitFor()
  phase = 'range edit, invalid server range and reload reset'
  await range('end').fill('2034-04-04')
  assert.equal(await result.isVisible(),false)
  assert.equal(await compare.isDisabled(),true)
  assert.equal(await field('amount').inputValue(),'')
  await apply('2034-01-01')
  assert.equal(await compare.isDisabled(),true)
  assert.match(await page.locator('#opening-status').textContent(),/No forecast shown/)
  await apply()
  await supply()
  await compare.click()
  await result.waitFor()
  await page.reload()
  await ready()
  assert.equal(await result.isVisible(),false)
  assert.equal(await compare.isDisabled(),true)
  assert.equal(await field('amount').inputValue(),'')
  assert.equal(await page.locator('#forecast').textContent(),baseline)
  assert.equal(snapshot(),before)
  phase = 'refuse a close invalidated between apply and compare'
  await apply()
  await supply()
  sql("INSERT INTO workbook_entries VALUES ('PER105_INVALIDATED','checking',2,'fictional-checking','2034-02-20','Fictional statement correction',1);")
  const invalidated = snapshot()
  await compare.click()
  await ready()
  assert.equal(await compare.isDisabled(),true)
  assert.equal(await result.isVisible(),false)
  assert.match(await page.locator('#opening-status').textContent(),/needs review/)
  assert.equal(snapshot(),invalidated)
  assert.deepEqual(writes,[])
  assert.equal(urls.some(url=>/2000\.00|90071992547409|installment|purchaseDate/.test(url)),false)
  phase = 'opt-in absent under the default app'
  const off = await start('')
  await page.goto(off)
  await ready()
  assert.equal(await panel.count(),0)
  assert.match(await page.locator('#default-horizon').textContent(),/Reserve \$500\.00/)
  assert.equal((await fetch(off + '/purchase-timing.js')).status,404)
  const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  console.log('PASS exact head '+sha+' · PostgreSQL '+sql('SHOW server_version;')+
    ' · Node '+process.version+' · Chromium '+browser.version()+
    ' · baseline 300000¢ low/500000¢ end; early 100000¢ low/-100000¢ margin; later 260000¢ low/+60000¢ margin; both 260000¢ end.'+
    ' Reverse, exact large cents, optional installment, invalid input/close, range/reload reset, no writes or hypothetical URL data, unchanged DB, and flag-off exclusion passed.')
} catch(error) {
  console.error('Purchase timing rehearsal failed at '+phase+': '+error.message)
  process.exitCode = 1
} finally {
  await browser?.close()
  for (const app of processes) app.kill()
}
