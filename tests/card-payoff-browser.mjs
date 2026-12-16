import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'

function sql(statement) {
  return execFileSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1',
    '-p', process.env.SCHEDULE_DB_PORT, '-U', 'postgres', '-d', 'easywind_synthetic'],
    {input:statement, encoding:'utf8', env:{...process.env, PGPASSWORD:'disposable-ci-only'},
      stdio:['pipe','pipe','pipe']}).trim()
}
const snapshot = () => sql(`SELECT jsonb_build_array(
  (SELECT jsonb_agg(t ORDER BY id) FROM transfers t),
  (SELECT jsonb_agg(p ORDER BY account,id) FROM postings p),
  (SELECT jsonb_agg(c ORDER BY account,through_day) FROM checkpoints c),
  (SELECT jsonb_agg(s ORDER BY account,id) FROM scheduled_entries s));`)
const query = '?statement=2036-02-10&end=2036-02-11'
const app = async flag => {
  const child = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{PATH:process.env.PATH, SCHEDULE_DB_PORT:process.env.SCHEDULE_DB_PORT,
      SCHEDULE_APP_PORT:'0', SCHEDULE_CARD_PAYOFF_REHEARSAL:flag},
    stdio:['ignore','pipe','ignore'],
  })
  children.push(child)
  const lines = createInterface({input:child.stdout})
  const [origin] = await Promise.race([once(lines,'line'), once(child,'exit').then(() => { throw new Error('App did not start') })])
  return origin
}
const children = []
let browser
let phase = 'startup'
try {
  const before = snapshot()
  const origin = await app('1')
  browser = await chromium.launch()
  const page = await browser.newPage()
  const panel = page.locator('#card-payoff')
  const optIn = panel.getByRole('checkbox')
  const rows = panel.locator('li')
  async function ready() {
    await page.locator('#apply-opening:enabled').waitFor()
  }
  async function apply(close, end) {
    await ready()
    await page.locator('#forecast-range input[name=close]').fill(close)
    await page.locator('#forecast-range input[name=end]').fill(end)
    await page.getByRole('button', {name:'Apply date range'}).click()
    await ready()
  }
  phase = 'initial opt-in and exact balances'
  await page.goto(origin + '/' + query + '&cardPayoff=1')
  await ready()
  assert.equal(await optIn.isChecked(),false)
  assert.equal(await rows.count(),0)
  const base = await page.locator('#forecast').textContent()
  assert.match(base,/Ending \$90,071,992,547,349\.92/)
  await optIn.check()
  await ready()
  assert.deepEqual(await rows.allTextContents(), [
    'Booked 2036-02-10: -$60.07 already included in checking; not deducted again.',
    'Approved checking at 2036-02-10: $90,071,992,547,349.92 · Separate card liability: $97.45',
    'Projected only 2036-02-11: -$20.13 from checking.',
    'Payment-only comparison at 2036-02-11: checking $90,071,992,547,329.79 · Separate projected card liability: $77.32',
  ])
  assert.equal(await page.locator('#forecast').textContent(),base)
  phase = 'response redaction and cutoff change'
  const direct = await fetch(origin + '/register-state' + query + '&cardPayoff=1').then(r => r.json())
  assert.doesNotMatch(JSON.stringify(direct.cardPayoff),/PER102_FIXTURE|statement-payment|planned-payment/)
  await page.locator('#forecast-range input[name=end]').fill('2036-02-12')
  assert.equal(await rows.count(),0)
  await apply('2036-02-04','2036-02-11')
  assert.equal(await rows.count(),0)
  assert.match(await panel.locator('output').textContent(),/unavailable/)
  await apply('2036-02-10','2036-02-11')
  assert.equal(await rows.count(),4)
  phase = 'reload and read-only snapshot'
  await page.reload()
  await ready()
  assert.equal(await optIn.isChecked(),false)
  assert.equal(await rows.count(),0)
  await optIn.check()
  await ready()
  assert.equal(await rows.count(),4)
  assert.equal(snapshot(),before)
  phase = 'invalidated close and flag absence'
  sql("INSERT INTO workbook_entries VALUES ('PER102_FIXTURE_INVALIDATE','checking',2,'fictional-checking','2036-02-09','Fixture correction',1);")
  const invalidated = snapshot()
  await apply('2036-02-10','2036-02-11')
  assert.equal(await rows.count(),0)
  assert.match(await page.locator('#opening-status').textContent(),/needs review/)
  assert.equal(snapshot(),invalidated)
  const disabled = await app('')
  await page.goto(disabled + '/' + query)
  await ready()
  assert.equal(await panel.count(),0)
  assert.equal((await fetch(disabled + '/register-state' + query + '&cardPayoff=1')).status,404)
  phase = 'database log redaction'
  // PostgreSQL writes to stderr; merge both streams without printing raw logs.
  const allLogs = execFileSync('bash', ['-c','docker logs "$1" 2>&1','_',process.env.PAYOFF_DB_CONTAINER],
    {encoding:'utf8', stdio:['ignore','pipe','pipe']})
  assert.doesNotMatch(allLogs,/PER102_FIXTURE|9007199254734992|Fictional purchase/)
  const sha = execFileSync('git',['rev-parse','HEAD'], {encoding:'utf8'}).trim()
  console.log('PASS ' + sha + ' PostgreSQL '+ sql('SHOW server_version_num;') +
    ', Node ' + process.version + ', Chromium ' + browser.version() +
    ': 9007199254734992 checking cents includes booked -6007 once; 9745 liability includes 3749 purchase;' +
    ' projected -2013 on 2036-02-11 gives 9007199254732979 cash and 7732 liability.' +
    ' Unchanged register and DB snapshots; alternate/invalidated cutoff, reload, opt-in and flag absence, and DB log scan verified.')
} catch {
  console.error('Linked card browser rehearsal failed at ' + phase + '; private diagnostics withheld.')
  process.exitCode = 1
} finally {
  await browser?.close()
  for (const child of children) child.kill()
}
