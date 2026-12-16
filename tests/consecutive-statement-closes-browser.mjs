import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, closeSync, openSync } from 'node:fs'
import { once } from 'node:events'
import { chromium } from 'playwright'

const dbPort = process.env.SCHEDULE_DB_PORT
assert.match(dbPort ?? '', /^\d{1,5}$/)
const db = query => execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
  '-p', dbPort, '-U','postgres','-d','easywind_synthetic','-c',query],
  {encoding:'utf8', env:{PATH:process.env.PATH, PGPASSWORD:'disposable-ci-only'}}).trim()
const start = async () => {
  // Hosted workflow creates this owner-only file and never prints it. Local
  // runs without the wrapper discard app diagnostics rather than inherit stderr.
  const logPath = process.env.REHEARSAL_PRIVATE_APP_LOG
  const appLog = logPath ? openSync(logPath,'a',0o600) : null
  let app
  try {
    app = spawn(process.execPath, ['local-register/server.mjs'], {
      env:{PATH:process.env.PATH, SCHEDULE_DB_PORT:dbPort, SCHEDULE_APP_PORT:'0',
        SCHEDULE_STATEMENT_REHEARSAL:'1'},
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

const state = () => db(`SELECT md5(jsonb_build_array(
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM workbook_entries t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM checkpoints t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM statement_close_provenance t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM csv_period_batches t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_entries t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM scheduled_create_receipts t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM check_intent t),
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM check_observation t)
)::text)`)
const wait = (page, selector, hasText) => page.locator(selector).filter({hasText}).waitFor()
const button = (page, name) => page.getByRole('button', {name, exact:true})
const anchor = 237500n
const first = { day:'2034-03-01', next:'2034-03-02', end:'2034-03-10',
  independentClose:255000n, dollars:'2,550.00', deltas:[32500n,-10550n,-4450n] }
const second = { day:'2034-03-31', next:'2034-04-01', end:'2034-04-10',
  independentClose:280001n, dollars:'2,800.01', deltas:[40000n,-12501n,-2498n] }
assert.equal(first.deltas.reduce((sum, cents) => sum + cents, anchor), first.independentClose)
assert.equal(second.deltas.reduce((sum, cents) => sum + cents, first.independentClose), second.independentClose)
const closes = () => db(`SELECT concat_ws('|',through_day,balance,needs_review::text) FROM checkpoints
 WHERE account='fictional-checking' AND through_day IN ('2034-03-01','2034-03-31') ORDER BY through_day;`)
const batches = () => db(`SELECT concat_ws('|',period_start,period_end,opening,closing,jsonb_array_length(normalized_rows))
 FROM csv_period_batches WHERE account='fictional-checking' ORDER BY period_end;`)
const postings = () => db(`SELECT concat_ws('|',effective,delta) FROM workbook_entries
 WHERE account='fictional-checking' AND workbook LIKE '["csv-period-v1"%'
 ORDER BY effective;`)
const approvals = () => db(`SELECT count(*) FROM statement_close_provenance
 WHERE account='fictional-checking' AND source='csv-period-v1';`)
const verification = async (page, period) => {
  await wait(page,'#opening-status','Verified statement close '+period.day+' · Opening $'+period.dollars+
    ' · Forecast starts '+period.next+' · Ends '+period.end)
  await wait(page,'#forecast','Ending $'+period.dollars+' · Low $'+period.dollars+' · On target')
  assert.equal(await page.locator('#entries tr').count(),0)
  await wait(page,'#forecast-scope','Future scheduled items only.')
}
const openForecast = async (page, period) => {
  await page.getByLabel('Saved statement close').selectOption(period.day)
  await page.getByLabel('Forecast end date').fill(period.end)
  await button(page,'Apply date range').click()
  await verification(page,period)
}
db("INSERT INTO checkpoints (account,through_day,balance) VALUES ('fictional-checking','2034-02-26',237500);")
const browser = await chromium.launch()
let server
let phase = 'startup'
try {
  server = await start()
  const page = await browser.newPage()
  await page.goto(server.url)
  const preview = button(page,'Preview statement without saving')
  const commit = button(page,'Commit fictional statement')
  const opening = page.getByLabel('Statement opening ($)')
  const closing = page.getByLabel('Statement closing ($)')
  const ready = async (cents, before) => {
    await preview.click()
    await wait(page,'#rehearsal-result','Calculated closing: '+cents+'¢. Discrepancy: 0¢. Ready to commit. Nothing saved.')
    assert.equal(state(),before)
  }
  await wait(page,'#rehearsal-period','2034-02-27 through 2034-03-01')
  phase = 'first-close'
  const baseline = state()
  await ready(first.independentClose,baseline)
  await commit.click()
  await wait(page,'#rehearsal-result','Fictional statement committed.')
  assert.equal(closes(),'2034-03-01|255000|false')
  assert.equal(batches(),'2034-02-27|2034-03-01|237500|255000|3')
  assert.equal(approvals(),'1')

  phase = 'selector'
  const statement = page.locator('#rehearsal-fixture')
  assert.equal(await statement.inputValue(),'cedar-walkthrough-v1')
  await statement.selectOption('cedar-followup-v1')
  await wait(page,'#rehearsal-period','2034-03-02 through 2034-03-31')
  phase = 'second-refusals'
  const firstOnly = state()
  assert.equal(await opening.inputValue(),'2550.00')
  assert.equal(await closing.inputValue(),'2800.01')
  await opening.fill('2550.01')
  await preview.click()
  await wait(page,'#rehearsal-result','Opening must match the approved, valid first Cedar statement close. Nothing was saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(state(),firstOnly)
  // Even if the independent close is also altered to make the arithmetic
  // match, the prior-day checkpoint still has the actual 255000-cent close.
  await closing.fill('2800.02')
  await preview.click()
  await wait(page,'#rehearsal-result','Opening must match the approved, valid first Cedar statement close. Nothing was saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(state(),firstOnly)
  phase = 'second-close'
  await opening.fill('2550.00')
  await closing.fill('2800.01')
  await ready(second.independentClose,firstOnly)
  await commit.click()
  await wait(page,'#rehearsal-result','Fictional statement committed.')
  phase = 'persisted-state'
  const both = state()
  assert.equal(closes(),'2034-03-01|255000|false\n2034-03-31|280001|false')
  assert.equal(batches(),'2034-02-27|2034-03-01|237500|255000|3\n2034-03-02|2034-03-31|255000|280001|3')
  assert.equal(postings(),[
    '2034-02-27|32500','2034-02-28|-10550','2034-03-01|-4450',
    '2034-03-02|40000','2034-03-15|-12501','2034-03-31|-2498'
  ].join('\n'))
  assert.equal(approvals(),'2')
  phase = 'replays'
  await commit.click()
  await wait(page,'#rehearsal-result','Already committed. No duplicate rows.')
  assert.equal(state(),both)
  // Attempt to replay the same period with a different closing balance.
  // The real UI rejects the contradiction before enabling a commit.
  await closing.fill('2800.02')
  await preview.click()
  await wait(page,'#rehearsal-result','Discrepancy: -1¢. Statement does not reconcile. Nothing saved.')
  assert.equal(await commit.isDisabled(),true)
  assert.equal(state(),both)
  phase = 'forecast'
  await page.reload()
  await openForecast(page,first)
  await openForecast(page,second)
  phase = 'restart'
  const {pathname,search} = new URL(page.url())
  const pid = server.app.pid
  await stop(server.app)
  server = await start()
  assert.notEqual(server.app.pid,pid)
  const fresh = await browser.newPage()
  await fresh.goto(server.url + pathname + search)
  await verification(fresh,second)
  await openForecast(fresh,first)
  assert.equal(state(),both)
  console.log(JSON.stringify({
    revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    node:process.version, chromium:browser.version(), postgres:db('SHOW server_version'),
    closeCents:[Number(first.independentClose),Number(second.independentClose)],
    savedOpenAndLowCents:[255000,280001], rows:6, receipts:2, wrongOpeningRefused:true,
    inconsistentAnchorRefused:true, contradictoryReplayRefused:true, exactReplayAddedRows:0,
    historicalDebitsReplayed:false, freshAppAndBrowser:true
  }))
} catch (error) {
  console.error('PER90_FAILURE_PHASE='+phase)
  throw error
} finally {
  await browser.close()
  if (server?.app.exitCode === null && server.app.signalCode === null) await stop(server.app)
}
