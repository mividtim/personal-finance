import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright'

const revision = execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim()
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
  console.log(JSON.stringify({revision, node:process.version, chromium:browser.version(),
    lostResponseAfterCommit:true, freshAppProcess:true, sameCreatePayload:true, conflictStatus:409,
    rowsAfterRetry:3, forecastAfterRetry:postCommitForecast, separateAccountDelta:'123',
    originalReceiptDelta:'-4201', editedRowDelta:'-4202'}))
  psql("SELECT create_scheduled_entry('fictional-checking','during-period','2034-01-14',1,'During statement',-10000)")
  psql("SELECT create_scheduled_entry('fictional-checking','on-close','2034-01-15',1,'On close date',-20000)")
  psql("SELECT create_scheduled_entry('fictional-checking','beyond-horizon','2035-01-03',1,'Beyond horizon',-99999)")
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

  // Synthetic, beyond the default horizon, to exercise the real custom range.
  psql(`
    INSERT INTO checkpoints (account, through_day, balance) VALUES
      ('fictional-checking','2035-01-31',-9007199254741001),
      ('fictional-other','2035-01-31',900);
    SELECT approve_statement_close('fictional-checking','2035-02-01','2035-02-28','fixture','picker-older',-9007199254741001);
    SELECT approve_statement_close('fictional-checking','2035-03-01','2035-03-31','fixture','picker-newer',-9007199254741001);
    SELECT approve_statement_close('fictional-other','2035-02-01','2035-03-30','fixture','picker-other',900);
  `)
  const pickerPage = await browser.newPage()
  await pickerPage.goto(server.url)
  const picker = pickerPage.getByLabel('Saved statement close')
  const pickerStatus = pickerPage.locator('#opening-status')
  const pickerForecast = pickerPage.locator('#forecast')
  const pickerEnd = pickerPage.getByLabel('Forecast end date')
  const pickerApply = () => pickerPage.getByRole('button', {name:'Apply date range'}).click()
  const olderPickerDate = '2035-02-28'
  await picker.locator('option[value="2035-02-28"]').waitFor({state:'attached'})
  assert.deepEqual(await picker.locator('option').allTextContents(), [
    'Choose a saved close', '2035-03-31 · -$90,071,992,547,410.01', '2035-02-28 · -$90,071,992,547,410.01',
  ])
  const previous = await pickerForecast.textContent()
  await pickerEnd.fill('2035-03-02')
  await picker.selectOption(olderPickerDate)
  assert.equal(await pickerPage.getByLabel('Statement close date').inputValue(), olderPickerDate)
  assert.equal(await pickerEnd.inputValue(), '2035-03-02')
  assert.equal(await pickerForecast.textContent(), previous)
  await pickerApply()
  const pickerOpening = 'Verified statement close 2035-02-28 · Opening -$90,071,992,547,410.01 · Forecast starts 2035-03-01 · Ends 2035-03-02'
  await pickerStatus.filter({hasText:pickerOpening}).waitFor()
  assert.equal(await pickerForecast.textContent(), 'Ending -$90,071,992,547,410.01 · Low -$90,071,992,547,410.01 · Overdraft')
  await pickerPage.reload()
  await pickerStatus.filter({hasText:pickerOpening}).waitFor()
  await picker.locator('option[value="2035-02-28"]').waitFor({state:'attached'})
  assert.equal(await picker.inputValue(), olderPickerDate)
  assert.equal(await pickerEnd.inputValue(), '2035-03-02')
  await picker.selectOption('2035-03-31')
  await pickerApply()
  await pickerStatus.filter({hasText:'No forecast shown.'}).waitFor()
  assert.equal(await pickerForecast.textContent(), '')
  await picker.selectOption(olderPickerDate)
  psql("UPDATE checkpoints SET needs_review=true WHERE account='fictional-checking' AND through_day IN ('2035-02-28','2035-03-31')")
  await pickerApply()
  await pickerStatus.filter({hasText:'Statement close needs review'}).waitFor()
  assert.equal(await pickerForecast.textContent(), '')
  await pickerPage.getByText('No usable approved statement closes.').waitFor()
  assert.equal(await picker.isDisabled(), true)
  await pickerPage.route('**/saved-statement-closes', route => route.fulfill({status:503}))
  await pickerPage.goto(server.url)
  await pickerPage.getByText('Saved statement closes are unavailable.').waitFor()
  assert.equal(await pickerForecast.textContent(), previous)
  console.log(JSON.stringify({revision, chromium:browser.version(), savedClosePicker:{
    eligibleCount:2, newestFirst:true, invalidatedAndOtherAccountExcluded:true, exactSignedCents:true,
    explicitApply:true, olderCloseSelected:true, reloadPreservedRange:true,
    staleAndTooLateCleared:true, emptyAndUnavailable:true, originalDefaultUnchanged:true}}))
  psql(`
    INSERT INTO checkpoints (account, through_day, balance)
      VALUES ('fictional-checking','2034-05-31',105000);
    SELECT create_scheduled_entry('fictional-checking','june-cleared','2034-06-25',1,'June cleared check',-5000);
    SELECT create_scheduled_entry('fictional-checking','june-mailed','2034-06-29',1,'June mailed check',-12500);
    SELECT record_check_intent('fictional-checking','june-cleared','2034-06-27');
    SELECT record_check_intent('fictional-checking','june-mailed','2034-07-03');
    INSERT INTO workbook_entries VALUES
      ('check-cutoff-browser','checks',2,'fictional-checking','2034-06-26','June posted check',-5000);
    SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',2);
    SELECT confirm_check_match('fictional-checking','check-cutoff-browser','checks',2,'june-cleared');
    SELECT approve_statement_close('fictional-checking','2034-06-01','2034-06-30','fixture','browser-june',100000);
  `)
  const june = '/?statement=2034-06-30'
  const juneOpening = 'Verified statement close 2034-06-30 · Opening $1,000.00 · Forecast starts 2034-07-01'
  const checkForecast = 'Ending $875.00 · Low $875.00 · On target'
  await fresh.goto(server.url + june)
  await fresh.locator('#opening-status').filter({hasText:juneOpening}).waitFor()
  const details = pg => pg.locator('#check-list li')
  const balances = pg => pg.locator('#entries tr td:nth-child(5)')
  assert.deepEqual(await details(fresh).allTextContents(), [
    'June cleared check · Matched and posted in statement close · Estimated clearing 2034-06-27 · Posted 2034-06-26',
    'June mailed check · Outstanding · Estimated clearing 2034-07-03',
  ])
  assert.equal(await fresh.locator('#forecast').textContent(), checkForecast)
  assert.equal((await balances(fresh).allTextContents()).filter(v => v !== '—').join(','), '$875.00')
  assert.equal(await fresh.locator('#entries tr').filter({hasText:'June mailed check'}).locator('td').first().textContent(), '2034-07-03')
  psql(`
    INSERT INTO workbook_entries VALUES
      ('check-cutoff-browser','checks',3,'fictional-checking','2034-07-02','Posted July check',-12500);
    SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',3);
  `)
  await fresh.getByRole('button', {name:'Apply opening'}).click()
  await details(fresh).filter({hasText:'Needs review: unmatched check posting · Posted 2034-07-02'}).waitFor()
  assert.match(await fresh.locator('#forecast').textContent(), /^Projection withheld/)
  assert.ok((await balances(fresh).allTextContents()).every(v => v === '—'))
  if (process.env.SCHEDULE_CHECK_INTENT_REHEARSAL === '1') {
    psql(`
      INSERT INTO workbook_entries VALUES
        ('check-cutoff-browser','checks',4,'fictional-checking','2035-12-31','Another viable posting',-12500),
        ('check-cutoff-browser','checks',5,'fictional-checking','2035-12-31','Different cents',-12501),
        ('check-cutoff-browser','checks',6,'other-checking','2034-07-02','Other account',-12500),
        ('check-cutoff-browser','checks',7,'fictional-checking','2034-06-28','Before issuance',-12500);
      SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',4);
      SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',5);
      SELECT record_check_observation('other-checking','check-cutoff-browser','checks',6);
      SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',7);
    `)
    const history = () => psql(`SELECT md5(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(w) ORDER BY to_jsonb(w)) FROM workbook_entries w),
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY to_jsonb(c)) FROM checkpoints c),
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY to_jsonb(e)) FROM scheduled_entries e),
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY to_jsonb(i)) FROM check_intent i),
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY to_jsonb(o)) FROM check_observation o
        WHERE (workbook,sheet,source_row) <> ('check-cutoff-browser','checks',3))
    )::text)`)
    const before = history()
    const match = (row, id = 'june-mailed') => fresh.evaluate(async ({row,id}) => {
      const r = await fetch('/scheduled/check-match', {method:'PUT', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id, workbook:'check-cutoff-browser', sheet:'checks', row})})
      return [r.status, await r.json()]
    }, {row,id})
    await fresh.getByRole('button',{name:'Review posted match: June mailed check'}).click()
    await fresh.getByText(/Multiple eligible postings/).waitFor()
    const select = fresh.getByLabel('Existing posted transaction')
    assert.equal(await select.inputValue(),'')
    assert.equal(await select.locator('option').count(),3)
    await fresh.getByRole('button',{name:'Confirm posted match'}).click()
    assert.equal(psql("SELECT count(*) FROM check_observation WHERE match_id='june-mailed'"),'0')
    for (const row of [5,6,7,999]) assert.equal((await match(row))[0],409)
    assert.equal((await match('3'))[0],400)
    assert.equal((await match(3,'june-cleared'))[0],409)
    assert.equal(history(),before)
    await select.selectOption('0')
    await fresh.getByRole('button',{name:'Confirm posted match'}).click()
    await fresh.getByText('Posted match confirmed.',{exact:true}).waitFor()
    assert.deepEqual(await match(3),[200,{result:'replayed'}])
    assert.equal((await match(4))[0],409)
    assert.equal(history(),before)
    assert.equal(psql("SELECT count(*) FROM check_observation WHERE match_id='june-mailed'"),'1')
    // Remove temporary deliberately unresolved test observations before unrelated scenarios.
    psql("DELETE FROM check_observation WHERE workbook='check-cutoff-browser' AND source_row BETWEEN 4 AND 7; DELETE FROM workbook_entries WHERE workbook='check-cutoff-browser' AND source_row BETWEEN 4 AND 7;")
    console.log(JSON.stringify({revision,node:process.version,chromium:browser.version(),postedMatch:{
      explicitIdentity:true, ambiguousNotPreselected:true, wrongAccountCentsAndIssuanceRefused:true,
      replayAndConflictingChoiceChecked:true, sourceAndCheckpointHistoryUnchanged:true}}))
  } else {
  assert.equal(psql("SELECT confirm_check_match('fictional-checking','check-cutoff-browser','checks',3,'june-mailed')"), 'accepted')
  }
  assert.equal(psql("SELECT record_check_observation('fictional-checking','check-cutoff-browser','checks',3)"), 'replayed')
  assert.equal(psql("SELECT confirm_check_match('fictional-checking','check-cutoff-browser','checks',3,'june-mailed')"), 'replayed')
  await fresh.getByRole('button', {name:'Apply opening'}).click()
  await details(fresh).filter({hasText:'June mailed check · Matched and posted · Estimated clearing 2034-07-03 · Posted 2034-07-02'}).waitFor()
  assert.equal(await fresh.locator('#forecast').textContent(), checkForecast)
  const julyRow = pg => pg.locator('#entries tr').filter({hasText:'June mailed check'})
  assert.equal(await julyRow(fresh).count(), 1)
  assert.equal(await julyRow(fresh).locator('td').first().textContent(), '2034-07-02')
  assert.equal((await balances(fresh).allTextContents()).filter(v => v !== '—').join(','), '$875.00')
  const checkPid = server.app.pid
  await stop(server.app)
  server = await start()
  assert.notEqual(server.app.pid, checkPid)
  const afterCheckRestart = await browser.newPage()
  await afterCheckRestart.goto(server.url + june)
  await afterCheckRestart.locator('#opening-status').filter({hasText:juneOpening}).waitFor()
  assert.equal(await afterCheckRestart.locator('#forecast').textContent(), checkForecast)
  assert.deepEqual(await details(afterCheckRestart).allTextContents(), await details(fresh).allTextContents())

  // Keep the prior default-horizon scenarios intact and use a distinct, late-year close.
  psql(`
    INSERT INTO checkpoints (account, through_day, balance)
      VALUES ('fictional-checking','2034-11-30',100007);
    SELECT create_scheduled_entry('fictional-checking','winter-matched','2034-12-30',99,'December matched check',-1001);
    SELECT create_scheduled_entry('fictional-checking','winter-bill','2034-12-31',1,'December scheduled bill',-10002);
    SELECT create_scheduled_entry('fictional-checking','winter-outstanding','2034-12-31',99,'January outstanding check',-2003);
    SELECT create_scheduled_entry('fictional-checking','winter-pay','2035-01-02',1,'January scheduled pay',3004);
    SELECT create_scheduled_entry('fictional-checking','winter-outside','2035-01-03',1,'Past requested end',-90001);
    SELECT create_scheduled_entry('fictional-other','winter-other','2035-01-01',1,'Other account winter',-999999);
    SELECT record_check_intent('fictional-checking','winter-matched','2035-01-01');
    SELECT record_check_intent('fictional-checking','winter-outstanding','2035-01-01');
    INSERT INTO workbook_entries VALUES
      ('winter-check','checks',2,'fictional-checking','2034-12-31','December check posting',-1001);
    SELECT record_check_observation('fictional-checking','winter-check','checks',2);
    SELECT confirm_check_match('fictional-checking','winter-check','checks',2,'winter-matched');
    SELECT approve_statement_close('fictional-checking','2034-12-01','2034-12-30','fixture','browser-winter',100007);
  `)
  // Check intent pins the original row's effective date and amount. A
  // supported edit cannot move the matched row past its in-range posting.
  psql(`
    DO $proof$
    BEGIN
      PERFORM edit_scheduled_entry('fictional-checking','winter-matched','2035-01-03',99,'December matched check',-1001);
      RAISE EXCEPTION 'Expected the check intent foreign key to refuse a date change';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END $proof$;
  `)
  assert.equal(psql("SELECT effective FROM read_scheduled_entries('fictional-checking') WHERE id='winter-matched'"), '2034-12-30')
  const rangePage = await browser.newPage()
  await rangePage.goto(server.url)
  await rangePage.locator('#opening-status').filter({hasText:'Fictional sample opening'}).waitFor()
  const defaultProjection = await rangePage.locator('#forecast').textContent()
  const openDate = rangePage.getByLabel('Statement close date')
  const endDate = rangePage.getByLabel('Forecast end date')
  const applyRange = rangePage.getByRole('button', {name:'Apply date range'})
  const rangeStatus = rangePage.locator('#opening-status')
  const rangeForecast = rangePage.locator('#forecast')
  const rangeOpening = 'Verified statement close 2034-12-30 · Opening $1,000.07 · Forecast starts 2034-12-31 · Ends 2035-01-02'
  const rangeProjection = 'Ending $900.05 · Low $870.01 · On target'
  const expectedRows = [
    ['2034-12-31','December matched check (Matched and posted)','$990.06'],
    ['2034-12-31','December scheduled bill','$890.04'],
    ['2035-01-01','January outstanding check (Outstanding)','$870.01'],
    ['2035-01-02','January scheduled pay','$900.05'],
  ]
  const assertRange = async () => {
    await rangeStatus.filter({hasText:rangeOpening}).waitFor()
    assert.equal(await rangeForecast.textContent(), rangeProjection)
    const actual = await rangePage.locator('#entries tr').evaluateAll(rows => rows
      .map(row => [0,2,4].map(column => row.cells[column].textContent))
      .filter(([, , balance]) => balance !== '—'))
    assert.deepEqual(actual, expectedRows)
    assert.equal(await rangePage.locator('#entries').getByText(/Past requested end|Beyond horizon|Other account winter/).count(), 0)
  }
  await openDate.fill('2034-12-30')
  await endDate.fill('2035-01-02')
  await applyRange.click()
  await assertRange()
  const compare = rangePage.getByRole('button', {name:'Compare fictional worksheet'})
  const worksheetStatus = rangePage.locator('#worksheet-preview output')
  const comparison = rangePage.getByRole('table', {name:'Saved and staged forecast comparison'})
  const snapshot = () => psql(`SELECT md5(coalesce(string_agg(t.relname || ':' || t.n_tup_ins || ':' ||
    t.n_tup_upd || ':' || t.n_tup_del, ',' ORDER BY t.relname), ''))
    FROM pg_stat_user_tables t`)
  const beforePreview = snapshot()
  const writes = []
  const watch = request => { if (request.method() !== 'GET') writes.push(request.method()) }
  rangePage.on('request', watch)
  await compare.click()
  await comparison.waitFor()
  assert.equal(await worksheetStatus.textContent(), 'Worksheet cutoff 2034-12-30 · 2 staged · 3 excluded')
  // Independent cents: 100007-1001-10002-5003-2003=81998 (low);
  // then +2504+3004=87506 (ending). Saved low 87001, ending 90005.
  assert.deepEqual(await comparison.locator('tbody tr').allTextContents(),
    ['Ending$900.05$875.06', 'Lowest$870.01$819.98'])
  assert.equal(await rangePage.locator('#worksheet-preview li').first().textContent(),
    '2034-12-31 · <Paper dock> · -$50.03')
  assert.equal(await rangePage.locator('#worksheet-preview li *').count(), 0)
  await assertRange()
  await endDate.fill('2034-12-31')
  assert.equal(await comparison.isVisible(), false)
  assert.equal(await compare.isDisabled(), true)
  await applyRange.click()
  await compare.click()
  await worksheetStatus.filter({hasText:'entirely within the applied date range'}).waitFor()
  assert.equal(await comparison.isVisible(), false)
  await openDate.fill('2034-06-30')
  await endDate.fill('2034-07-04')
  await applyRange.click()
  await compare.click()
  await worksheetStatus.filter({hasText:'does not match the applied close'}).waitFor()
  assert.equal(await rangeForecast.textContent(), checkForecast)
  assert.equal(await comparison.isVisible(), false)
  await openDate.fill('2034-12-30')
  await endDate.fill('2035-01-02')
  await applyRange.click()
  await compare.click()
  await comparison.waitFor()
  await rangePage.reload()
  await assertRange()
  assert.equal(await compare.isDisabled(), true)
  assert.equal(await comparison.isVisible(), false)
  assert.equal(await worksheetStatus.textContent(), '')
  assert.deepEqual(writes, [])
  assert.equal(snapshot(), beforePreview)
  rangePage.off('request', watch)

  psql("SELECT create_scheduled_entry('fictional-checking','worksheet-duplicate','2034-12-31',20,'  <Paper dock>  ',-5003)")
  await applyRange.click()
  const beforeDuplicate = snapshot()
  await compare.click()
  await worksheetStatus.filter({hasText:'potential duplicate of a saved scheduled entry'}).waitFor()
  assert.equal(await comparison.isVisible(), false)
  assert.equal(await rangeForecast.textContent(), 'Ending $850.02 · Low $819.98 · On target')
  assert.equal(snapshot(), beforeDuplicate)
  psql("DELETE FROM scheduled_entries WHERE id='worksheet-duplicate'")
  await applyRange.click()
  await assertRange()
  console.log(JSON.stringify({revision, worksheetPreview:'verified', staged:2, excluded:3,
    savedEnding:90005, savedLow:87001, stagedEnding:87506, stagedLow:81998,
    duplicateRefused:true, cutoffMismatchRefused:true, outOfRangeRefused:true,
    inputCleared:true, reloadReset:true, literalRendering:true, persistedMutations:0}))
  assert.equal(new URL(rangePage.url()).search, '?statement=2034-12-30&end=2035-01-02')
  await rangePage.reload()
  await assertRange()
  assert.equal(await openDate.inputValue(), '2034-12-30')
  assert.equal(await endDate.inputValue(), '2035-01-02')
  await endDate.fill('2034-12-29')
  await applyRange.click()
  await rangeStatus.filter({hasText:'No forecast shown.'}).waitFor()
  assert.equal(await rangeForecast.textContent(), '')
  assert.ok((await balances(rangePage).allTextContents()).every(v => v === '—'))
  for (const [statement, end] of [['2034-02-30','2034-03-01'], ['2034-12-30','2036-01-02'],
    ['', '2035-01-02'], ['2034-12-30',''], ['2034-12-30','2034-12-30']]) {
    const query = new URLSearchParams({statement, end})
    assert.equal((await rangePage.request.get(server.url + '/register-state?' + query)).status(), 400)
  }
  await rangePage.goto(server.url + '/?statement=2034-12-29&end=2035-01-02')
  await rangeStatus.filter({hasText:'Statement close unavailable for this checking account'}).waitFor()
  assert.equal(await rangeForecast.textContent(), '')
  await rangePage.locator('#opening-choice').selectOption('')
  await rangePage.getByRole('button', {name:'Apply opening'}).click()
  await rangeStatus.filter({hasText:'Fictional sample opening'}).waitFor()
  assert.equal(await rangeForecast.textContent(), defaultProjection)
  console.log(JSON.stringify({revision, node:process.version, chromium:browser.version(), rangeOpening,
    rangeProjection, runningBalances:expectedRows.map(row => [row[0],row[2]]), reloadedInBrowser:true,
    rejected:['reversed','invalid calendar day','overlong','missing close','missing end','empty projection','unavailable close'],
    staleBalancesCleared:true, trackedEffectiveDateChangeRefused:true, defaultProjection}))

  if (process.env.SCHEDULE_CANCELLATION_REHEARSAL === '1') {
    const urlPath = '/?statement=2034-12-30&end=2035-01-02'
    const payment = await browser.newPage()
    const post = (pg, id, cancelled) => pg.evaluate(async ({id,cancelled}) => {
      const response = await fetch('/scheduled/cancellation', {method:'PUT',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({id,cancelled})})
      return [response.status, await response.json()]
    }, {id,cancelled})
    const history = () => psql(`SELECT md5(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(w) ORDER BY to_jsonb(w)) FROM workbook_entries w),
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY to_jsonb(c)) FROM checkpoints c),
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM scheduled_create_receipts r),
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY to_jsonb(e)) FROM scheduled_entries e WHERE id <> 'winter-bill')
    )::text)`)
    const unchanged = history()
    const bill = pg => pg.locator('#entries tr').filter({hasText:'December scheduled bill'})
    const action = (pg, verb) => bill(pg).getByRole('button', {name:verb + ' payment: December scheduled bill'})
    const status = pg => pg.locator('#status')
    const forecast = pg => pg.locator('#forecast').textContent()
    const cancelledProjection = 'Ending $1,000.07 · Low $970.03 · On target'
    await payment.goto(server.url + urlPath)
    await action(payment,'Cancel').waitFor()
    assert.equal(await forecast(payment), rangeProjection)
    assert.equal(await payment.getByRole('button', {name:/Cancel payment: (December matched|January outstanding)/}).count(), 0)
    assert.deepEqual(await post(payment,'winter-matched',true), [409,{error:'Tracked checks cannot be cancelled or restored here.'}])
    assert.deepEqual(await post(payment,'winter-outstanding',false), [409,{error:'Tracked checks cannot be cancelled or restored here.'}])
    assert.deepEqual(await post(payment,'winter-other',true), [404,{error:'Scheduled entry not found in this checking account.'}])
    assert.equal(await forecast(payment), rangeProjection)
    await action(payment,'Cancel').click()
    await status(payment).filter({hasText:'Payment cancelled.'}).waitFor()
    assert.equal(await forecast(payment), cancelledProjection)
    assert.deepEqual((await bill(payment).locator('td').allTextContents()).slice(0,5),
      ['2034-12-31','1','December scheduled bill (Cancelled)','-$100.02','—'])
    assert.equal(await bill(payment).getByRole('button',{name:/^Edit/}).count(),0)
    const priorPid = server.app.pid
    await stop(server.app)
    server = await start()
    assert.notEqual(server.app.pid, priorPid)
    const reopened = await browser.newPage()
    await reopened.goto(server.url + urlPath)
    await action(reopened,'Restore').waitFor()
    assert.equal(await forecast(reopened), cancelledProjection)
    await action(reopened,'Restore').click()
    await status(reopened).filter({hasText:'Payment restored.'}).waitFor()
    assert.equal(await forecast(reopened), rangeProjection)
    assert.deepEqual((await bill(reopened).locator('td').allTextContents()).slice(0,5),
      ['2034-12-31','1','December scheduled bill','-$100.02','$890.04'])
    const dropped = async route => {
      const response = await route.fetch()
      assert.equal(response.status(),200)
      await route.abort()
    }
    await reopened.route('**/scheduled/cancellation', dropped)
    await action(reopened,'Cancel').click()
    await status(reopened).filter({hasText:'Change not confirmed.'}).waitFor()
    await action(reopened,'Restore').waitFor()
    assert.equal(await forecast(reopened), cancelledProjection)
    await reopened.unroute('**/scheduled/cancellation', dropped)
    await action(reopened,'Restore').click()
    await status(reopened).filter({hasText:'Payment restored.'}).waitFor()
    await reopened.reload()
    await action(reopened,'Cancel').waitFor()
    assert.equal(await forecast(reopened), rangeProjection)
    assert.equal(history(),unchanged)
    console.log(JSON.stringify({revision, node:process.version, chromium:browser.version(),
      cancellation:{opening:100007, payment:-10002, initialAndRestored:{ending:90005,low:87001},
        cancelled:{ending:100007,low:97003}, originalOrder:1, freshAppAndContext:true,
        trackedAndOtherAccountRefused:true, lostResponseRefetchedWithoutSuccess:true,
        otherSchedulePostingsCheckpointsAndReceiptsUnchanged:true}}))
  }

  if (process.env.SCHEDULE_CHECK_INTENT_REHEARSAL === '1') {
    const urlPath = '/?statement=2034-12-30&end=2035-01-02'
    const checkPage = await browser.newPage()
    const post = (pg, id, expectedClearing) => pg.evaluate(async ({id,expectedClearing}) => {
      const response = await fetch('/scheduled/check-intent', {method:'PUT',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({id,expectedClearing})})
      return [response.status, await response.json()]
    }, {id,expectedClearing})
    const history = () => psql(`SELECT md5(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(w) ORDER BY to_jsonb(w)) FROM workbook_entries w),
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY to_jsonb(c)) FROM checkpoints c),
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM scheduled_create_receipts r),
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY to_jsonb(e)) FROM scheduled_entries e),
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY to_jsonb(o)) FROM check_observation o),
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY to_jsonb(i)) FROM check_intent i WHERE check_id <> 'winter-bill')
    )::text)`)
    const count = () => psql("SELECT count(*) FROM check_intent WHERE check_id='winter-bill'")
    const action = pg => pg.getByRole('button', {name:'Track outstanding check: December scheduled bill'})
    const status = pg => pg.locator('#status')
    await checkPage.goto(server.url + urlPath)
    await action(checkPage).waitFor()
    assert.equal(await checkPage.locator('#forecast').textContent(), rangeProjection)
    assert.equal(await checkPage.getByRole('button', {name:/Track outstanding check: (December matched|January outstanding|January scheduled pay)/}).count(),0)
    psql("SELECT set_scheduled_cancellation('fictional-checking','winter-bill',true)")
    const cancelled = history()
    assert.equal((await post(checkPage,'winter-bill','2035-01-02'))[0],409)
    assert.equal(history(),cancelled)
    psql("SELECT set_scheduled_cancellation('fictional-checking','winter-bill',false)")
    const unchanged = history()
    assert.equal((await post(checkPage,'winter-other','2035-01-02'))[0],404)
    assert.equal((await post(checkPage,'winter-pay','2035-01-02'))[0],409)
    assert.equal((await post(checkPage,'winter-bill','2035-02-30'))[0],400)
    assert.equal((await post(checkPage,'winter-bill','2034-12-30'))[0],409)
    assert.equal((await post(checkPage,'winter-matched','2035-01-02'))[0],409)
    assert.equal((await post(checkPage,'browser-winter','2035-01-02'))[0],404)
    assert.equal(history(),unchanged)
    assert.equal(count(),'0')
    const submit = async () => {
      await action(checkPage).click()
      await checkPage.getByLabel('Expected clearing date').fill('2035-01-02')
      await checkPage.getByRole('button',{name:'Save outstanding check'}).click()
    }
    const refuse = route => route.fulfill({status:409,json:{error:'The rehearsal refused the check.'}})
    await checkPage.route('**/scheduled/check-intent',refuse)
    await submit()
    await status(checkPage).filter({hasText:'The rehearsal refused the check.'}).waitFor()
    assert.equal(await checkPage.locator('#forecast').textContent(),rangeProjection)
    assert.equal(count(),'0')
    await checkPage.unroute('**/scheduled/check-intent',refuse)
    await submit()
    await status(checkPage).filter({hasText:'Outstanding check tracked.'}).waitFor()
    assert.equal(count(),'1')
    // Reset this synthetic intent only, so the same UI also exercises an actually committed but lost response.
    psql("DELETE FROM check_intent WHERE account='fictional-checking' AND check_id='winter-bill'")
    await checkPage.reload()
    const drop = async route => {
      assert.equal((await route.fetch()).status(),200)
      await route.abort()
    }
    await checkPage.route('**/scheduled/check-intent',drop)
    await submit()
    await status(checkPage).filter({hasText:'Check not confirmed.'}).waitFor()
    const assertTracked = async pg => {
      await pg.locator('#check-list').getByText('December scheduled bill · Outstanding · Estimated clearing 2035-01-02',{exact:true}).waitFor()
      assert.equal(await action(pg).count(),0)
      assert.equal(await pg.locator('#forecast').textContent(),rangeProjection)
      assert.deepEqual(await pg.locator('#entries tr').evaluateAll(rows => rows
        .map(row => [0,2,4].map(column => row.cells[column].textContent))
        .filter(([, , balance]) => balance !== '—')), [
          ['2034-12-31','December matched check (Matched and posted)','$990.06'],
          ['2035-01-01','January outstanding check (Outstanding)','$970.03'],
          ['2035-01-02','December scheduled bill (Outstanding)','$870.01'],
          ['2035-01-02','January scheduled pay','$900.05'],
        ])
    }
    await assertTracked(checkPage)
    await checkPage.unroute('**/scheduled/check-intent',drop)
    assert.deepEqual(await post(checkPage,'winter-bill','2035-01-02'),
      [200,{expectedClearing:'2035-01-02',result:'replayed'}])
    assert.equal((await post(checkPage,'winter-bill','2035-01-01'))[0],409)
    assert.equal(count(),'1')
    assert.equal(psql("SELECT issued_on || '|' || assumed_on || '|' || delta FROM check_intent WHERE check_id='winter-bill'"),
      '2034-12-31|2035-01-02|-10002')
    assert.equal(history(),unchanged)
    const priorPid = server.app.pid
    await stop(server.app)
    server = await start()
    assert.notEqual(server.app.pid,priorPid)
    const reopened = await browser.newPage()
    await reopened.goto(server.url + urlPath)
    await assertTracked(reopened)
    await reopened.goto(server.url)
    await reopened.locator('#opening-status').filter({hasText:'Fictional sample opening'}).waitFor()
    assert.equal(await reopened.locator('#forecast').textContent(),defaultProjection)
    console.log(JSON.stringify({revision, node:process.version, chromium:browser.version(),
      checkIntent:{issued:'2034-12-31',expected:'2035-01-02',intentCount:1, debit:-10002,
        running:[99006,97003,87001,90005], low:87001, ending:90005, freshAppAndContext:true,
        invalidOrOutOfScopeRefused:true, lostResponseRefetchedWithoutSuccess:true, historyAndDefaultUnchanged:true}}))
  }

  psql(`
    SELECT create_scheduled_entry('fictional-checking','july-expired','2034-07-02',1,'July unresolved check',-2500);
    SELECT record_check_intent('fictional-checking','july-expired','2034-07-03');
    SELECT approve_statement_close('fictional-checking','2034-07-01','2034-07-04','fixture','browser-july',87500);
  `)
  await afterCheckRestart.goto(server.url + '/?statement=2034-07-04')
  await details(afterCheckRestart).filter({hasText:'July unresolved check · Needs review: clearing assumption on or before close'}).waitFor()
  assert.match(await afterCheckRestart.locator('#opening-status').textContent(), /Opening \$875\.00/)
  assert.match(await afterCheckRestart.locator('#forecast').textContent(), /^Projection withheld/)
  assert.ok((await balances(afterCheckRestart).allTextContents()).every(v => v === '—'))
  console.log(JSON.stringify({revision, juneOpening, outstandingAndMatched:checkForecast,
    assumedOn:'2034-07-03', postedOn:'2034-07-02', priorPostedDebitExcluded:true,
    ambiguousPostingWithheld:true, expiredAssumptionWithheld:true, replayAndFreshApp:true}))
  console.log('Chromium + PostgreSQL: create/edit; cents, tied order, and forecast survived a fresh app/browser; DB rejected save retained saved state; other account excluded and unchanged.')
} finally {
  await browser.close()
  if (server) await stop(server.app)
}
