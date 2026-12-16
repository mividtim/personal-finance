import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright'

const dbPort = process.env.SCHEDULE_DB_PORT || '5432'
const db = query => execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
  '-p', dbPort, '-U','postgres','-d','easywind_synthetic','-c',query],
  {encoding:'utf8', env:{PATH:process.env.PATH, PGPASSWORD:'disposable-ci-only'}}).trim()
const snapshot = () => db(`SELECT (SELECT count(*) FROM csv_period_batches),
  (SELECT count(*) FROM workbook_entries WHERE workbook LIKE '["csv-period-v1"%'),
  (SELECT count(*) FROM statement_close_provenance WHERE source='csv-period-v1'),
  (SELECT balance FROM checkpoints WHERE account='fictional-checking' AND through_day='2034-03-01'),
  (SELECT needs_review FROM checkpoints WHERE account='fictional-checking' AND through_day='2034-03-01');`)
const start = async enabled => {
  const app = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{PATH:process.env.PATH, SCHEDULE_DB_PORT:dbPort, SCHEDULE_APP_PORT:'0',
      SCHEDULE_STATEMENT_REHEARSAL:enabled ? '1' : '0'}, stdio:['ignore','pipe','inherit']})
  try {
    const [line] = await once(app.stdout,'data',{signal:AbortSignal.timeout(5000)})
    return {app,url:String(line).trim()}
  } catch (error) { app.kill(); throw error }
}
const stop = async app => {
  const exited = once(app,'exit',{signal:AbortSignal.timeout(5000)})
  app.kill()
  await exited
}
const verified = 'Verified statement close 2034-03-01 · Opening $2,550.00 · Forecast starts 2034-03-02'
const original = 'Ending $2,550.00 · Low $2,550.00 · On target'
const wait = (page, selector, hasText) => page.locator(selector).filter({hasText}).waitFor()
const postStatus = (page, closing) => page.evaluate(async closing => (await fetch('/statement-rehearsal/commit',{
  method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({opening:'2375.00',closing})
})).status, closing)
db("INSERT INTO checkpoints (account,through_day,balance) VALUES ('fictional-checking','2034-02-26',237500);")
const browser = await chromium.launch()
let server
try {
  server = await start(false)
  const page = await browser.newPage()
  await page.goto(server.url)
  assert.equal(await page.locator('#statement-rehearsal').isVisible(), false)
  assert.equal(await postStatus(page,'2550.00'),404)
  await stop(server.app)
  server = await start(true)
  await page.goto(server.url)
  await wait(page,'#rehearsal-period','2034-02-27 through 2034-03-01')
  const preview = page.getByRole('button',{name:'Preview statement without saving'})
  const commit = page.getByRole('button',{name:'Commit fictional statement'})
  const firstPicker = page.locator('#rehearsal-fixture')
  await firstPicker.selectOption('cedar-followup-v1')
  await preview.click()
  await wait(page,'#rehearsal-result','Opening must match the approved, valid first Cedar statement close.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(snapshot(),'0|0|0||')
  await firstPicker.selectOption('cedar-walkthrough-v1')
  const closing = page.getByLabel('Statement closing ($)')
  assert.equal(await page.locator('#rehearsal-rows li').count(),3)
  assert.equal(await commit.isDisabled(),true)
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: 0¢. Ready to commit. Nothing saved.')
  assert.equal(snapshot(),'0|0|0||')
  await closing.fill('2550.01')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: -1¢. Statement does not reconcile. Nothing saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(await postStatus(page,'2550.01'),422)
  assert.equal(snapshot(),'0|0|0||')
  await closing.fill('2550.00')
  await preview.click()
  await commit.click()
  await wait(page,'#rehearsal-result','Fictional statement committed.')
  assert.equal(snapshot(),'1|3|1|255000|f')
  await commit.click()
  await wait(page,'#rehearsal-result','Already committed. No duplicate rows.')
  assert.equal(snapshot(),'1|3|1|255000|f')
  await page.getByRole('link',{name:'Open saved statement forecast'}).click()
  await wait(page,'#opening-status',verified)
  await wait(page,'#forecast',original)
  const openDate = page.getByLabel('Statement close date')
  const endDate = page.getByLabel('Forecast end date')
  const apply = page.getByRole('button',{name:'Apply date range'})
  const compare = page.getByRole('button',{name:'Compare fictional worksheet'})
  await openDate.fill('2034-03-01')
  await endDate.fill('2034-03-03')
  await apply.click()
  assert.equal(await page.locator('#worksheet-preview li').count(),0)
  const writes = []
  const watch = request => { if (request.method() !== 'GET') writes.push(request.method()) }
  page.on('request',watch)
  await compare.click()
  const heading = page.getByRole('heading',{name:'Fictional Cedar Worksheet'})
  await heading.waitFor()
  const rows = page.locator('#worksheet-preview li')
  const comparison = page.getByRole('table',{name:'Saved and staged forecast comparison'})
  await comparison.waitFor()
  assert.equal(await page.locator('#worksheet-preview output').textContent(),
    'Worksheet cutoff 2034-03-01 · 2 staged · 3 excluded')
  assert.deepEqual(await rows.allTextContents(), [
    '2034-03-02 · Cedar planned supplies · -$12.34',
    '2034-03-03 · Cedar planned refund · $5.67'
  ])
  assert.deepEqual(await comparison.locator('tbody tr').allTextContents(),
    ['Ending$2,550.00$2,543.33','Lowest$2,550.00$2,537.66'])
  assert.equal(await page.locator('#forecast').textContent(),original)
  await endDate.fill('2034-03-02')
  assert.equal(await comparison.isVisible(),false)
  await apply.click()
  await compare.click()
  await wait(page,'#worksheet-preview output','entirely within the applied date range')
  assert.equal(await rows.count(),0)
  assert.equal(await comparison.isVisible(),false)
  assert.deepEqual(writes,[])
  assert.equal(snapshot(),'1|3|1|255000|f')
  page.off('request',watch)
  // Restore the original non-range forecast before checking import refusal and restart.
  await page.goto(server.url + '/?statement=2034-03-01')
  await wait(page,'#opening-status',verified)
  await wait(page,'#forecast',original)
  await closing.fill('2550.01')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: -1¢. Statement does not reconcile.')
  assert.equal(await postStatus(page,'2550.01'),422)
  const conflicting = await page.evaluate(async () => (await fetch('/statement-rehearsal/commit',{
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({opening:'2375.01',closing:'2550.01'})
  })).status)
  assert.equal(conflicting,503)
  assert.equal(await page.locator('#forecast').textContent(),original)
  assert.equal(snapshot(),'1|3|1|255000|f')
  const restartPath = new URL(page.url()).pathname + new URL(page.url()).search
  const pid = server.app.pid
  await stop(server.app)
  server = await start(true)
  assert.notEqual(server.app.pid,pid)
  const fresh = await browser.newPage()
  await fresh.goto(server.url + restartPath)
  await wait(fresh,'#opening-status',verified)
  await wait(fresh,'#forecast',original)
  assert.equal(snapshot(),'1|3|1|255000|f')
  const picker = fresh.locator('#rehearsal-fixture')
  const second = 'cedar-followup-v1'
  const secondBalances = {fixture:second, opening:'2550.00', closing:'2800.01'}
  const send = (mode, data) => fresh.evaluate(async ({mode,data}) => (await fetch(
    '/statement-rehearsal/' + mode,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
    })).status,{mode,data})
  await picker.waitFor()
  assert.deepEqual(await picker.locator('option').evaluateAll(options => options.map(o => o.value)),
    ['cedar-walkthrough-v1',second])
  assert.equal(await picker.inputValue(),'cedar-walkthrough-v1')
  const freshPreview = fresh.getByRole('button',{name:'Preview statement without saving'})
  const freshCommit = fresh.locator('#rehearsal-commit')
  await freshPreview.click()
  await wait(fresh,'#rehearsal-result','Ready to commit.')
  const switchWrites = []
  const trackWrites = request => { if (request.method() !== 'GET') switchWrites.push(request.method()) }
  fresh.on('request',trackWrites)
  await picker.selectOption(second)
  assert.equal(await freshCommit.isDisabled(),true)
  assert.equal(await fresh.locator('#rehearsal-result').textContent(),'')
  assert.deepEqual(switchWrites,[])
  fresh.off('request',trackWrites)
  await wait(fresh,'#rehearsal-period','2034-03-02 through 2034-03-31')
  assert.equal(await fresh.getByLabel('Statement opening ($)').inputValue(),'2550.00')
  assert.equal(await fresh.getByLabel('Statement closing ($)').inputValue(),'2800.01')
  assert.deepEqual(await fresh.locator('#rehearsal-rows li').allTextContents(),[
    '2034-03-02 · Demo payroll · 40000¢','2034-03-15 · Demo groceries · -12501¢',
    '2034-03-31 · Demo transit pass · -2498¢'
  ])
  await freshPreview.click()
  await wait(fresh,'#rehearsal-result','Calculated closing: 280001¢. Discrepancy: 0¢. Ready to commit.')
  assert.equal(snapshot(),'1|3|1|255000|f')
  await fresh.getByLabel('Statement opening ($)').fill('2550.01')
  await freshPreview.click()
  await wait(fresh,'#rehearsal-result','Opening must match the approved, valid first Cedar statement close.')
  assert.equal(await freshCommit.isDisabled(),true)
  for (const mode of ['preview','commit']) {
    assert.equal(await send(mode,{...secondBalances, opening:'2550.01', closing:'2800.02'}),422)
    for (const data of [
      {...secondBalances, fixture:'unknown'},
      {...secondBalances, batch:second}, {...secondBalances, start:'2034-02-01'},
      {...secondBalances, end:'2034-04-01'}, {...secondBalances, rows:[]},
      {...secondBalances, opening:'1000000000000.00'}
    ]) assert.equal(await send(mode,data),400)
  }
  assert.equal(snapshot(),'1|3|1|255000|f')
  assert.equal(await fresh.locator('#forecast').textContent(),original)
  await fresh.getByLabel('Statement opening ($)').fill('2550.00')
  await freshPreview.click()
  await freshCommit.click()
  await wait(fresh,'#rehearsal-result','Fictional statement committed.')
  assert.equal(snapshot(),'2|6|2|255000|f')
  assert.equal(db("SELECT balance FROM checkpoints WHERE account='fictional-checking' AND through_day='2034-03-31'"),'280001')
  assert.equal(await fresh.locator('#rehearsal-open').getAttribute('href'),'/?statement=2034-03-31')
  await freshCommit.click()
  await wait(fresh,'#rehearsal-result','Already committed. No duplicate rows.')
  assert.equal(snapshot(),'2|6|2|255000|f')
  const container = process.env.REHEARSAL_POSTGRES_CONTAINER
  if (process.env.GITHUB_ACTIONS === 'true') assert.ok(container, 'Hosted database log check requires its service container')
  if (container) {
    assert.match(container, /^[0-9a-f]{12,64}$/)
    // PostgreSQL container logs arrive on either stream. Never print them on failure.
    const capture = spawnSync('docker', ['logs',container], {encoding:'utf8'})
    assert.equal(capture.status,0,'Could not inspect disposable PostgreSQL logs')
    const logs = capture.stdout + capture.stderr
    assert.ok(logs.includes('database system is ready to accept connections'), 'Database log capture lacked startup evidence')
    const noFixtureContents = !['Demo reimbursement','Demo groceries','Demo transit pass',
      'cedar-walkthrough-v1','237501','255001','Demo payroll','cedar-followup-v1','280001','280002'].some(marker => logs.includes(marker))
    assert.ok(noFixtureContents, 'Disposable PostgreSQL logs contained a transaction or balance canary')
    console.log('PASS: database logs captured; no transaction or balance canaries after confirmed refusal and conflict.')
  }
  console.log(JSON.stringify({
    revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    chromium:browser.version(), postgres:db('SHOW server_version'), previewWrote:false,
    acceptedCents:'255000', ledgerRows:3, batches:1, approvedCloses:1, replayAddedRows:0,
    cedarWorksheetStaged:2, cedarWorksheetExcluded:3, cedarRangeRefused:true, worksheetWrote:false,
    secondFixturePreviewCents:280001, secondFixtureApprovedCloseCents:280001, earlierCloseStillValid:true, fixtureSwitchWrote:false, wrongOpeningAndOverridesRefused:true,
    mismatchRefused:true, databaseConflictRefused:true, savedForecastPreserved:true, freshAppAndBrowser:true
  }))
} finally {
  await browser.close()
  if (server?.app.exitCode === null && server.app.signalCode === null) await stop(server.app)
}
