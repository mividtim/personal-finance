import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, closeSync, openSync } from 'node:fs'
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
const start = async () => {
  // Hosted workflow creates this owner-only file and never prints it. Local
  // runs without the wrapper discard app diagnostics rather than inherit stderr.
  const logPath = process.env.REHEARSAL_PRIVATE_APP_LOG
  const appLog = logPath ? openSync(logPath,'a',0o600) : null
  let app
  try {
    app = spawn(process.execPath, ['local-register/server.mjs'], {
      env:{PATH:process.env.PATH, SCHEDULE_DB_PORT:dbPort, SCHEDULE_APP_PORT:'0',
        SCHEDULE_STATEMENT_REHEARSAL:'1', SCHEDULE_CHECK_INTENT_REHEARSAL:'1'},
      stdio:['ignore','pipe',appLog ?? 'ignore']})
  } finally {
    if (appLog !== null) closeSync(appLog)
  }
  if (logPath) app.stdout.on('data', chunk => appendFileSync(logPath,chunk,{mode:0o600}))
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

const state = (hideMatch = false) => db(`SELECT md5(jsonb_build_array(
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM workbook_entries t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM checkpoints t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM statement_close_provenance t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM csv_period_batches t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_entries t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_create_receipts t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM check_intent t),
  (SELECT jsonb_agg(j ORDER BY j) FROM (SELECT to_jsonb(t)
    ${hideMatch ? "- 'match_id'" : ''} AS j FROM check_observation t) observations)
)::text)`)
const otherAccount = () => db(`SELECT md5(jsonb_build_array(
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_entries t WHERE account='fictional-other'),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM checkpoints t WHERE account='fictional-other'),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM workbook_entries t WHERE account='fictional-other'),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_create_receipts t WHERE account='fictional-other'),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM check_intent t WHERE account='fictional-other'),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM check_observation t WHERE account='fictional-other')
)::text)`)
const wait = (page, selector, hasText) => page.locator(selector).filter({hasText}).waitFor()
const button = (page, name) => page.getByRole('button', {name, exact:true})
const scheduleRow = page => page.locator('#entries tr').filter({hasText:'Cedar cycle check'})
const forecast = (page, balance) => wait(page,'#forecast','Ending $'+balance+' · Low $'+balance+' · On target')
const comparison = page => page.getByRole('table',{name:'Saved and staged forecast comparison'})
const compare = async (page, expected) => {
  await button(page,'Compare fictional worksheet').click()
  await page.getByRole('heading',{name:'Fictional Cedar Worksheet',exact:true}).waitFor()
  await wait(page,'#worksheet-preview output','2 staged · 3 excluded')
  await comparison(page).waitFor()
  assert.deepEqual(await comparison(page).locator('tbody tr').evaluateAll(rows =>
    rows.map(row => Array.from(row.cells, cell => cell.textContent))), expected)
  assert.deepEqual(await page.locator('#worksheet-preview li').allTextContents(), [
    '2034-03-02 · Cedar planned supplies · -$12.34',
    '2034-03-03 · Cedar planned refund · $5.67'
  ])
}
db("INSERT INTO checkpoints (account,through_day,balance) VALUES ('fictional-checking','2034-02-26',237500);")
const otherBefore = otherAccount()
const browser = await chromium.launch()
let server
try {
  server = await start()
  const page = await browser.newPage()
  await page.goto(server.url)
  await wait(page,'#rehearsal-period','2034-02-27 through 2034-03-01')
  const before = state()
  const preview = button(page,'Preview statement without saving')
  const commit = button(page,'Commit fictional statement')
  await page.getByLabel('Statement closing ($)').fill('2550.01')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: -1¢. Statement does not reconcile. Nothing saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(state(),before)
  await page.getByLabel('Statement closing ($)').fill('2550.00')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: 0¢. Ready to commit. Nothing saved.')
  assert.equal(state(),before)
  await commit.click()
  await wait(page,'#rehearsal-result','Fictional statement committed.')
  assert.equal(snapshot(),'1|3|1|255000|f')
  const committed = state()
  await commit.click()
  await wait(page,'#rehearsal-result','Already committed. No duplicate rows.')
  assert.equal(state(),committed)
  // PER-90 preflight: this mounted fixture has no second period selector.
  // Advancing only the balances does not advance the statement period/batch.
  // First use a one-cent wrong opening against the independent close.
  await page.getByLabel('Statement opening ($)').fill('2375.01')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: 1¢. Statement does not reconcile. Nothing saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(state(),committed)

  // The next opening is the saved close. Even when the arithmetic matches
  // the mounted rows, this is a contradictory replay, not a new period.
  await page.getByLabel('Statement opening ($)').fill('2550.00')
  await page.getByLabel('Statement closing ($)').fill('2725.00')
  await preview.click()
  await wait(page,'#rehearsal-result','Calculated closing: 272500¢. Discrepancy: 0¢. Ready to commit. Nothing saved.')
  assert.equal(state(),committed)
  await commit.click()
  await wait(page,'#rehearsal-result','Commit not confirmed.')
  assert.equal(state(),committed)
  assert.equal(snapshot(),'1|3|1|255000|f')
  // Reload to populate the saved-close picker from the committed database state.
  await page.reload()
  await page.getByLabel('Saved statement close').selectOption('2034-03-01')
  await page.getByLabel('Forecast end date').fill('2034-03-10')
  await button(page,'Apply date range').click()
  await wait(page,'#opening-status','Verified statement close 2034-03-01 · Opening $2,550.00 · Forecast starts 2034-03-02')
  await forecast(page,'2,550.00')
  await compare(page, [
    ['Ending','$2,550.00','$2,543.33'],
    ['Lowest','$2,550.00','$2,537.66']
  ])
  assert.equal(state(),committed)
  await forecast(page,'2,550.00')

  const entry = page.locator('#entry')
  await entry.getByLabel('Date',{exact:true}).fill('2034-03-03')
  await entry.getByLabel('Description').fill('Cedar cycle check')
  await entry.getByLabel('Signed amount ($)').fill('-125.01')
  await button(page,'Save new entry').click()
  await wait(page,'#entries','Cedar cycle check')
  assert.equal(await scheduleRow(page).locator('td').first().textContent(),'2034-03-03')
  await forecast(page,'2,424.99')
  await button(page,'Track outstanding check: Cedar cycle check').click()
  await page.getByLabel('Expected clearing date').fill('2034-03-07')
  await button(page,'Save outstanding check').click()
  await wait(page,'#status','Outstanding check tracked. This does not mark it cleared.')
  await wait(page,'#check-list','Estimated clearing 2034-03-07')
  assert.equal(await scheduleRow(page).locator('td').first().textContent(),'2034-03-07')
  await forecast(page,'2,424.99')
  db(`INSERT INTO workbook_entries VALUES
    ('cedar-cycle-observed','checking',2,'fictional-checking','2034-03-06','Cedar cycle posting',-12501);
    SELECT record_check_observation('fictional-checking','cedar-cycle-observed','checking',2);`)
  await button(page,'Apply date range').click()
  await wait(page,'#forecast','Projection withheld')
  const beforeMatch = state()
  // Compare all durable state except the one observation link that may change.
  const beforeLink = state(true)
  await button(page,'Review posted match: Cedar cycle check').click()
  const choice = page.getByLabel('Existing posted transaction')
  await choice.waitFor()
  assert.equal(await choice.inputValue(),'')
  assert.equal(await choice.locator('option').count(),2)
  assert.equal(state(),beforeMatch)
  await choice.selectOption({label:'2034-03-06 / -$125.01 / cedar-cycle-observed / checking / row 2'})
  await button(page,'Confirm posted match').click()
  await wait(page,'#status','Posted match confirmed.')
  await wait(page,'#check-list','Posted 2034-03-06')
  assert.equal(await scheduleRow(page).locator('td').first().textContent(),'2034-03-06')
  assert.equal(await scheduleRow(page).count(),1)
  assert.equal(await page.locator('#entries').getByText('Other account only').count(),0)
  await forecast(page,'2,424.99')
  assert.equal(snapshot(),'1|3|1|255000|f')
  assert.equal(db("SELECT count(*) FROM check_observation WHERE match_id IS NOT NULL AND workbook='cedar-cycle-observed'"),'1')
  assert.equal(state(true),beforeLink)
  const matched = state()
  await compare(page, [
    ['Ending','$2,424.99','$2,418.32'],
    ['Lowest','$2,424.99','$2,418.32']
  ])
  assert.equal(state(),matched)
  const {pathname,search} = new URL(page.url())
  const pid = server.app.pid
  await stop(server.app)
  server = await start()
  assert.notEqual(server.app.pid,pid)
  const fresh = await browser.newPage()
  await fresh.goto(server.url + pathname + search)
  await forecast(fresh,'2,424.99')
  await wait(fresh,'#check-list','Posted 2034-03-06')
  assert.equal(await fresh.locator('#worksheet-preview output').textContent(),'')
  assert.equal(await comparison(fresh).isVisible(),false)
  assert.equal(await button(fresh,'Compare fictional worksheet').isDisabled(),true)
  assert.equal(state(),matched)
  await button(fresh,'Apply date range').click()
  await compare(fresh, [
    ['Ending','$2,424.99','$2,418.32'],
    ['Lowest','$2,424.99','$2,418.32']
  ])
  assert.equal(state(),matched)
  assert.equal(otherAccount(),otherBefore)
  console.log(JSON.stringify({
    revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    node:process.version, chromium:browser.version(), postgres:db('SHOW server_version'),
    wrongOpeningRefused:true, contradictoryMountedFixtureReplayRefused:true,
    secondPeriodImported:false, closeCents:255000, mismatchRefusedWithoutWrites:true, importedRows:3, replayAddedRows:0,
    stagedCents:[-1234,567], stagedEndingBeforeCheckCents:254333, stagedLowBeforeCheckCents:253766,
    stagedEndingAndLowAfterMatchCents:241832, stagingWrote:false, stagingClearedOnRestart:true,
    expected:'2034-03-07', posted:'2034-03-06', endingAndLowCents:242499,
    matchedPostings:1, otherAccountUnchanged:true, oneCharge:true, freshAppAndBrowser:true
  }))
} finally {
  await browser.close()
  if (server?.app.exitCode === null && server.app.signalCode === null) await stop(server.app)
}
