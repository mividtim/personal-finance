import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright'

const psql = query => execFileSync('psql', ['-XAtw', '-v','ON_ERROR_STOP=1', '-h','127.0.0.1',
  '-p', process.env.SCHEDULE_DB_PORT || '5432', '-U','postgres', '-d','easywind_synthetic', '-c', query],
  {encoding:'utf8', env:{...process.env, PGPASSWORD:'disposable-ci-only'}}).trim()
const start = async () => {
  const app = spawn(process.execPath, ['local-register/server.mjs'], {
    env:{...process.env, SCHEDULE_APP_PORT:'0'}, stdio:['ignore','pipe','inherit']})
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
  console.log('Chromium + PostgreSQL: create/edit; cents, tied order, and forecast survived a fresh app/browser; DB rejected save retained saved state; other account excluded and unchanged.')
} finally {
  await browser.close()
  if (server) await stop(server.app)
}
