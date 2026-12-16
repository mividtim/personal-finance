import { spawn, execFileSync } from 'node:child_process'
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
async function start(flag) {
  const app = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{...process.env, SCHEDULE_APP_PORT:'0', SCHEDULE_MONTHLY_REHEARSAL:flag}, stdio:['ignore','pipe','ignore']})
  apps.push(app)
  const [line] = await once(app.stdout,'data', {signal:AbortSignal.timeout(5000)})
  return String(line).trim()
}
const wait = (selector, value) => page.locator(selector).filter({hasText:value}).waitFor()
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
const counts = () => sql("SELECT (SELECT count(*) FROM monthly_checking_debits), (SELECT count(*) FROM scheduled_entries), (SELECT count(*) FROM postings), (SELECT count(*) FROM statement_close_provenance)")
let stage = 'setup'
try {
  console.log(JSON.stringify({revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    os: process.platform, node:process.version, chromium:browser.version()}))
  const baseline = counts()
  const enabled = await start('1')
  await page.goto(enabled)
  await wait('#opening-status','Fictional sample opening')
  const defaultSummary = await page.locator('#forecast').textContent()
  assert.equal(await monthlyRows.count(), 0)
  stage = 'applied full range'
  await apply('2034-03-31')
  await exact(100000n - 2301n - 4n*cents)
  const rows = await page.locator('#entries tr[data-source-id]').evaluateAll(rs =>
    rs.map(r => [JSON.parse(r.dataset.sourceId),r.cells[0].textContent,r.cells[4].textContent]))
  const m = d => ['monthly-checking','fictional-checking','monthly-bill',d]
  assert.deepEqual(rows, [
    [['manual-scheduled','historic'],'2033-12-31','—'],
    [['tracked-check','mailed'],'2034-01-31',expected(100000n - 2301n)],
    [m('2034-01-31'),'2034-01-31',expected(100000n-2301n-cents)],
    [['manual-scheduled','monthly-bill'],'2034-01-31',expected(100000n-2301n-2n*cents)],
    [m('2034-02-28'),'2034-02-28',expected(100000n-2301n-3n*cents)],
    [m('2034-03-31'),'2034-03-31',expected(100000n-2301n-4n*cents)],
  ])
  assert.equal(await monthlyRows.getByRole('button').count(), 0)
  assert.deepEqual(await monthlyRows.locator('td:last-child').allTextContents(), ['Read only','Read only','Read only'])
  await wait('#check-list','Matched and posted')
  assert.equal(counts(),baseline)
  console.log('Full range: Dec close excluded; Jan 31, Feb 28, Mar 31; matched check then monthly then overlapping manual; exact bigint cents and no writes.')
  stage = 'reload and shortened range'
  await page.reload()
  await exact(100000n - 2301n - 4n*cents)
  await apply('2034-02-28')
  await exact(100000n - 2301n - 3n*cents)
  assert.equal(await monthlyRows.count(), 2)
  stage = 'overflow and recovery'
  sql("INSERT INTO monthly_checking_debits SELECT 'fictional-checking','overflow-' || n,'2034-03-01','2034-03-01',-1 FROM generate_series(1,254) n")
  await apply('2034-03-31')
  await wait('#forecast','Projection withheld: too many saved monthly debits.')
  assert.equal(await monthlyRows.count(),0)
  assert.ok((await page.locator('#entries td:nth-child(5)').allTextContents()).every(x => x === '—'))
  assert.ok(await page.getByRole('button',{name:'Compare fictional worksheet'}).isDisabled())
  await apply('2034-02-28')
  await exact(100000n - 2301n - 3n*cents)
  console.log('Reload matched, shorter range omitted March, 257 occurrences withheld all balances and cleared prior rows, reopening the shorter range recovered.')
  sql("DELETE FROM monthly_checking_debits WHERE account = 'fictional-checking' AND series_id LIKE 'overflow-%'")
  stage = 'flag-off parity'
  const disabled = await start('0')
  await page.goto(disabled)
  await wait('#opening-status','Fictional sample opening')
  assert.equal(await page.locator('#forecast').textContent(), defaultSummary)
  await apply('2034-03-31')
  await exact(100000n - 2301n - cents)
  assert.equal(await monthlyRows.count(), 0)
  const result = await page.evaluate(async () =>
    Object.hasOwn(await (await fetch('/register-state?statement=2033-12-31&end=2034-03-31')).json(),'monthly'))
  assert.equal(result, false)
  console.log('Flag-off default and applied forecasts preserved, no occurrence payload.')
} catch {
  console.error('Saved monthly Chromium verification failed: ' + stage)
  process.exitCode = 1
} finally {
  await browser.close()
  for (const app of apps) app.kill()
}
