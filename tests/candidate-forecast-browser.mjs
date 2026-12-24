import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {createHash, generateKeyPairSync, randomBytes, sign, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const port = process.env.SCHEDULE_DB_PORT
assert.ok(/^[1-9][0-9]{0,4}$/.test(port ?? ''), 'Disposable PostgreSQL port required')
const user = 'easywind_candidate_forecast'
const password = randomBytes(24).toString('hex')
const psql = (input, role = 'postgres') => execFileSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1',
  '-h', '127.0.0.1', '-p', port, '-U', role, '-d', 'easywind_synthetic'], {
  input, encoding:'utf8', env:{PATH:process.env.PATH,
    PGPASSWORD:role === user ? password : 'disposable-ci-only'}, stdio:['pipe','pipe','ignore']
}).trim()
const account = 'fictional-checking'
const scope = {account, firstClose:'2033-12-31', lastDay:'2035-12-31'}
const capability = 'public.candidate_forecast_snapshot(text,date,date,date,date)'
psql(`
  CREATE ROLE ${user} LOGIN PASSWORD '${password}';
  INSERT INTO accounts(id,currency) VALUES ('fictional-checking','USD'), ('unrelated-checking','USD');
  INSERT INTO checkpoints(account,through_day,balance) VALUES
    ('fictional-checking','2034-11-30',120000), ('unrelated-checking','2034-11-30',33333);
  SELECT approve_statement_close('fictional-checking','2034-12-01','2034-12-31','fictional','dec',120000);
  SELECT approve_statement_close('unrelated-checking','2034-12-01','2034-12-31','fictional','dec',33333);
  INSERT INTO scheduled_entries(account,id,effective,position,description,delta) VALUES
    ('fictional-checking','mailed-check','2034-12-29',1,'Mailed check',-25000),
    ('fictional-checking','other-check','2034-12-30',1,'Other check',-1234),
    ('fictional-checking','jan-credit','2035-01-09',1,'January scheduled credit',1234),
    ('unrelated-checking','hidden-credit','2035-01-05',1,'Unrelated scheduled credit',999999);
  SELECT record_check_intent('fictional-checking','mailed-check','2035-01-05');
  SELECT record_check_intent('fictional-checking','other-check','2035-01-02');
  INSERT INTO workbook_entries(workbook,sheet,source_row,account,effective,description,delta)
    VALUES ('fictional','posted',2,'fictional-checking','2035-01-08','Other check posting',-1234);
  SELECT record_check_observation('fictional-checking','fictional','posted',2);
  SELECT confirm_check_match('fictional-checking','fictional','posted',2,'other-check');
` + readFileSync('tests/restricted-pg18-role.sql','utf8').replace(/\bpostgres\b/g,user))
for (const file of ['tests/scoped-register-rls.sql', 'db/optional/candidate-scope.sql',
  'db/optional/candidate-forecast-read.sql']) psql(readFileSync(file,'utf8'))
psql(`INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
  VALUES ('${user}', 'forecast', '${account}', '${scope.firstClose}', '${scope.lastDay}');`)
const logProfile = {
  log_statement:'none', log_duration:'off', log_min_duration_statement:'-1',
  log_min_duration_sample:'-1', log_transaction_sample_rate:'0',
  log_parameter_max_length:'0', log_parameter_max_length_on_error:'0',
  log_error_verbosity:'terse', log_min_messages:'error'
}
psql(Object.entries(logProfile).map(([name,value]) =>
  `ALTER ROLE ${user} IN DATABASE easywind_synthetic SET ${name} = '${value}';`).join('\n'))
const grant = () => psql(`GRANT EXECUTE ON FUNCTION ${capability} TO ${user};`)
const readScope = `SELECT ${capability.split('(')[0]}('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);`
const snapshot = () => psql(`SELECT json_build_array(
  (SELECT json_agg(s ORDER BY account,id) FROM scheduled_entries s),
  (SELECT json_agg(c ORDER BY account,through_day) FROM checkpoints c),
  (SELECT json_agg(p ORDER BY account,period_end) FROM statement_close_provenance p),
  (SELECT json_agg(i ORDER BY account,check_id) FROM check_intent i),
  (SELECT json_agg(o ORDER BY account,posted_on,source_row) FROM check_observation o),
  (SELECT json_agg(w ORDER BY account,source_row) FROM workbook_entries w));`)
const initial = snapshot()

const keys = generateKeyPairSync('rsa',{modulusLength:2048})
const identity = {issuer:'https://forecast-access.example',audience:'candidate-forecast',ownerSubject:'owner'}
const now = Math.floor(Date.now()/1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function assertion(subject) {
  const data = encode({alg:'RS256',kid:'fixture'})+'.'+encode({
    iss:identity.issuer,aud:[identity.audience],sub:subject,email:'owner@example.invalid',type:'app',iat:now,nbf:now,exp:now+600})
  return data+'.'+sign('sha256',Buffer.from(data),keys.privateKey).toString('base64url')
}

const fixtureHost = 'forecast.example.test'
const localHost = '127.0.0.1:4180'
const header = 'cf-access-jwt-assertion'
const owner = assertion('owner')
let forwardedHost = localHost
let forwardedAssertion = owner
let target, proxy, browser
const apps = new Set()
const dir = mkdtempSync(join(process.env.CANDIDATE_SCRATCH_DIR ?? tmpdir(),'candidate-forecast-rehearsal-'))
const bundle = join(dir,'trust.json')
writeFileSync(bundle, JSON.stringify({
  issuedAt:now-60,expiresAt:now+600,keys:[{kid:'fixture',alg:'RS256',notBefore:now-60,notAfter:now+600,
    pem:keys.publicKey.export({type:'spki',format:'pem'})}]
}), {mode:0o600})

async function start(origin, forecast, expectRejection = false) {
  const env = {PATH:process.env.PATH,SCHEDULE_APP_PORT:'0',SCHEDULE_GATEWAY_OWNER:'1',
    SCHEDULE_GATEWAY_CONFIG:JSON.stringify(identity),SCHEDULE_CANDIDATE_KEY_BUNDLE:bundle,
    SCHEDULE_CANDIDATE_MODE:'synthetic',SCHEDULE_CANDIDATE_LOCAL_HOST:localHost,
    SCHEDULE_CANDIDATE_WRITE_ORIGIN:origin,SCHEDULE_CANDIDATE_DB_HOST:'127.0.0.1',
    SCHEDULE_CANDIDATE_DB_PORT:port,SCHEDULE_CANDIDATE_DB_USER:user,
    SCHEDULE_CANDIDATE_DB_NAME:'easywind_synthetic',SCHEDULE_CANDIDATE_DB_PASSWORD:password,
    SCHEDULE_CHECK_INTENT_REHEARSAL:'1',SCHEDULE_MONTHLY_REHEARSAL:'1',
    SCHEDULE_CANCELLATION_REHEARSAL:'1',SCHEDULE_CARD_PAYOFF_REHEARSAL:'1',
    SCHEDULE_PURCHASE_TIMING_REHEARSAL:'1'}
  if (forecast !== undefined) env.SCHEDULE_CANDIDATE_FORECAST_READ = JSON.stringify(forecast)
  const app = spawn(process.execPath,['local-register/candidate.mjs'],{env,stdio:['ignore','pipe','pipe']})
  apps.add(app)
  app.once('exit', () => apps.delete(app))
  const startup = await Promise.race([
    once(app.stdout,'data').then(([data]) => ({target:data.toString().trim()})),
    once(app,'close').then(([code]) => ({code})),
  ])
  if (expectRejection) assert.equal(startup.code,1,'Bad candidate configuration started listening')
  else assert.match(startup.target ?? '', /^http:\/\/127\.0\.0\.1:\d+$/,'Candidate failed to start')
  return startup.target
}

try {
  const cert = join(dir,'cert.pem'), key = join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN='+fixtureHost,'-addext','subjectAltName=DNS:'+fixtureHost,'-keyout',key,'-out',cert],{stdio:'ignore'})
  const certificate = readFileSync(cert)
  const pin = createHash('sha256').update(new X509Certificate(certificate).publicKey.export({
    type:'spki',format:'der'})).digest('base64')
  proxy = createServer({key:readFileSync(key),cert:certificate}, (incoming,res) => {
    const headers = {...incoming.headers,host:forwardedHost}
    delete headers[header]
    if (forwardedAssertion !== undefined) headers[header] = forwardedAssertion
    const forward = request(target+incoming.url,{method:incoming.method,headers}, upstream => {
      res.writeHead(upstream.statusCode,upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error', () => {res.writeHead(502);res.end()})
    incoming.pipe(forward)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  const origin = 'https://'+fixtureHost+':'+proxy.address().port
  await start(origin,scope,true) // Role has no capability grant.
  grant()
  await start(origin,{...scope,lastDay:'2035-12-30'},true)
  await start(origin,{...scope,account:'unrelated-checking'},true)
  target = await start(origin,scope)
  browser = await chromium.launch({executablePath:process.env.CANDIDATE_CHROMIUM_PATH,args:[
    '--no-proxy-server','--host-resolver-rules=MAP '+fixtureHost+' 127.0.0.1',
    '--ignore-certificate-errors-spki-list='+pin]})
  console.log('Chromium '+browser.version()+' · Node '+process.version+' · PostgreSQL '+psql('SHOW server_version;'))
  const page = await browser.newPage()
  const get = (path, options) => page.evaluate(async ({path, options}) => {
    const response = await fetch(path,options)
    return {status:response.status,body:await response.json()}
  },{path, options})
  const requestRange = (end, close = '2034-12-31') => '/register-state?statement='+close+'&end='+end
  const picker = page.getByRole('combobox',{name:'Saved statement close'})
  const summary = page.locator('#forecast')
  const open = async path => assert.equal((await page.goto(origin+path)).status(),200)
  const apply = async (close, end, expected) => {
    await picker.selectOption(close)
    await page.getByLabel('Forecast end date').fill(end)
    await page.getByRole('button',{name:'Apply date range'}).click()
    await page.waitForFunction(text => document.querySelector('#forecast').textContent === text,expected)
  }

  await open('/')
  assert.equal(await page.evaluate(() => location.protocol), 'https:')
  assert.deepEqual((await get('/saved-statement-closes')).body,[{date:'2034-12-31',balance:'120000'}])
  await apply('2034-12-31','2035-01-05','Ending $950.00 · Low $950.00 · Below reserve')
  assert.match(await page.locator('#default-horizon').textContent(), /Reserve \$1,000\.00/)
  assert.match(await page.locator('#opening-status').textContent(), /Opening \$1,200\.00.*Forecast starts 2035-01-01/)
  assert.match(await page.locator('#check-list').textContent(), /mailed-check.*Outstanding.*2035-01-05/)
  assert.deepEqual((await get(requestRange('2035-01-05'))).body.checks,[
    {id:'mailed-check',state:'outstanding',date:'2035-01-05',delta:'-25000'},
    {id:'other-check',state:'posted',date:null,delta:null}])
  console.log('Dec 31 120000 cents minus Jan 5 outstanding 25000 cents = ending and low 95000 cents, below reserve 100000.')

  const expected = 'Ending $950.00 · Low $937.66 · Below reserve'
  await apply('2034-12-31','2035-01-09',expected)
  assert.deepEqual(await page.locator('#entries tr').allTextContents(),[
    '2035-01-05—mailed-check (Outstanding)-$250.00$950.00Read only',
    '2035-01-08—other-check (Matched and posted)-$12.34$937.66Read only',
    '2035-01-091January scheduled credit$12.34$950.00Read only'])
  assert.equal(await page.locator('#entry').isVisible(),false)
  assert.equal(await page.getByRole('button',{name:/^Edit /}).count(),0)
  await page.reload()
  await page.waitForFunction(text => document.querySelector('#forecast').textContent === text,expected)
  await page.waitForFunction(() => {
    const select = document.querySelector('#saved-close-picker select')
    return !select.disabled && select.value === '2034-12-31'
  })
  assert.equal(await page.getByLabel('Forecast end date').inputValue(),'2035-01-09')
  console.log('Jan 8 matched -1234 cents replaces the Jan 2 estimate. Jan 9 scheduled +1234 cents restores 95000; low 93766. Reload reproduced the range and totals.')

  for (const query of [
    'end=2035-01-05','statement=2034-12-31','statement=&end=2035-01-05',
    'statement=2034-12-31&end=2034-12-30','statement=2034-12-31&end=2034-12-31',
    'statement=2034-12-31&end=2035-02-30','statement=2034-12-31&end=2035-01-05&end=2035-01-06',
    'statement=2034-12-31&statement=2034-12-31&end=2035-01-05',
    'statement=2034-12-31&end=2035-01-05&account=unrelated-checking',
    'statement=2034-12-30&end=2035-01-05','statement=2033-12-30&end=2034-01-02',
    'statement=2034-12-31&end=2036-01-01','statement=2033-12-31&end=2035-01-05',
  ]) assert.equal((await get('/register-state?'+query)).status,400,query)
  await open('/?statement=2034-12-31&end=2035-02-30')
  await page.getByText('Approved forecast range unavailable.',{exact:false}).waitFor()
  assert.equal(await summary.textContent(),'')
  for (const suffix of ['cardPayoff=1','statement=2034-12-31&end=2035-01-05&cardPayoff=1']) {
    await open('/?'+suffix)
    await page.getByText('Could not load the register.',{exact:false}).waitFor()
    assert.equal(await summary.textContent(),'')
  }
  for (const value of [undefined,'invalid',assertion('non-owner')]) {
    forwardedAssertion = value
    assert.equal((await get('/saved-statement-closes')).status,403)
    assert.equal((await get(requestRange('2035-01-05'))).status,403)
  }
  forwardedAssertion = owner
  forwardedHost = 'wrong.example.test'
  assert.equal((await get(requestRange('2035-01-05'))).status,403)
  forwardedHost = localHost
  for (const path of ['/statement-rehearsal','/statement-rehearsal/preview','/statement-rehearsal/commit',
    '/scheduled/check-intent','/scheduled/monthly','/scheduled/cancellation',
    '/purchase-timing.js','/register-state?cardPayoff=1']) {
    const result = await page.evaluate(async path => (await fetch(path)).status,path)
    assert.equal(result,404,path)
  }
  const edit = (id,date) => get('/scheduled',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id,date,position:'1',description:'Write refusal',delta:'1234'})})
  assert.equal((await edit('jan-credit','2034-12-31')).status,404)
  assert.equal((await edit('mailed-check','2035-01-05')).status,400)
  assert.throws(() => psql('SELECT * FROM check_intent;',user))
  assert.throws(() => psql('SELECT * FROM check_observation;',user))
  assert.equal(psql("SELECT count(*) FROM scheduled_entries WHERE effective >= DATE '2035-01-01';",user),'0')
  assert.equal(psql("UPDATE scheduled_entries SET delta = 0 WHERE id = 'jan-credit';",user),'UPDATE 0')
  assert.equal(snapshot(),initial)
  console.log('Missing, invalid, duplicate, reversed, unapproved, out-of-scope and overlong ranges refused. Assertion, owner and Host refusals, restricted SQL, write boundary and unrelated routes verified. Database snapshot unchanged.')

  psql(`
    INSERT INTO workbook_entries(workbook,sheet,source_row,account,effective,description,delta)
      VALUES ('fictional','posted',3,'fictional-checking','2035-01-08','Mailed check posting',-25000);
    SELECT record_check_observation('fictional-checking','fictional','posted',3);
    SELECT confirm_check_match('fictional-checking','fictional','posted',3,'mailed-check');
    SELECT approve_statement_close('fictional-checking','2035-01-01','2035-01-31','fictional','jan',93766);
  `)
  const next = snapshot()
  await open('/')
  await apply('2034-12-31','2035-01-09',expected)
  assert.deepEqual(await page.locator('#entries tr').allTextContents(),[
    '2035-01-08—mailed-check (Matched and posted)-$250.00$950.00Read only',
    '2035-01-08—other-check (Matched and posted)-$12.34$937.66Read only',
    '2035-01-091January scheduled credit$12.34$950.00Read only'])
  await apply('2035-01-31','2035-02-05','Ending $937.66 · Low $937.66 · Below reserve')
  assert.deepEqual((await get(requestRange('2035-02-05','2035-01-31'))).body.checks,[
    {id:'mailed-check',state:'posted-in-close',date:null,delta:null},
    {id:'other-check',state:'posted-in-close',date:null,delta:null}])
  assert.equal(await page.locator('#entries tr').count(),0)
  assert.equal(snapshot(),next)
  console.log('A DBA seeded the January approved close at 93766 cents with both postings included. February has no repeat deduction or write.')

  psql(`
    INSERT INTO workbook_entries(workbook,sheet,source_row,account,effective,description,delta)
      VALUES ('fictional','posted',4,'fictional-checking','2035-02-02','Unmatched posting',-102);
    SELECT record_check_observation('fictional-checking','fictional','posted',4);
  `)
  await page.reload()
  await page.getByText('Projection withheld: review tracked checks', {exact:false}).waitFor()
  const review = (await get(requestRange('2035-02-05','2035-01-31'))).body
  assert.equal(review.needsReview, true)
  assert.deepEqual(review.checks.map(({id}) => id), ['mailed-check', 'other-check'])
  assert.doesNotMatch(JSON.stringify(review), /Unmatched posting|fictional.*posted/)
  console.log('An unresolved February posting withheld the forecast while the response retained only tracked check IDs.')

  psql("UPDATE checkpoints SET needs_review = true WHERE account = 'fictional-checking' AND through_day='2034-12-31';")
  assert.deepEqual((await get('/saved-statement-closes')).body,[{date:'2035-01-31',balance:'93766'}])
  assert.equal((await get(requestRange('2035-01-05'))).status,400)
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_duration = 'on';`)
  assert.equal((await get('/saved-statement-closes')).status,503)
  assert.equal((await get(requestRange('2035-02-05','2035-01-31'))).status,503)
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_duration = 'off';`)
  psql(`REVOKE EXECUTE ON FUNCTION ${capability} FROM ${user};`)
  assert.equal((await get('/saved-statement-closes')).status,503)
  assert.throws(() => psql(readScope,user))

  target = await start(origin,undefined)
  await open('/')
  assert.equal(await page.locator('#forecast-range').count(),0)
  assert.equal((await get('/saved-statement-closes')).status,404)
  assert.equal((await get(requestRange('2035-01-05'))).status,400)
  const fixed = (await get('/register-state')).body
  assert.deepEqual(fixed.entries.map(entry => entry.id),['mailed-check','other-check'])
  assert.doesNotMatch(JSON.stringify(fixed), /2035-01-31|jan-credit|hidden-credit/)
  console.log('Startup rejected scope and grant mismatch. Invalidation, runtime grant/logging drift and fixed default behavior verified.')
} finally {
  if (browser) await browser.close()
  if (proxy) await new Promise(resolve => proxy.close(resolve))
  for (const app of apps) app.kill()
  rmSync(dir,{recursive:true,force:true})
}
