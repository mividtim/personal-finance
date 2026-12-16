import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {generateKeyPairSync, randomBytes, sign} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const port = process.env.SCHEDULE_DB_PORT
const user = 'easywind_candidate_ci'
const password = randomBytes(24).toString('hex')
const psql = input => execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1',
  '-h','127.0.0.1','-p',port,'-U','postgres','-d','easywind_synthetic'], {
  input,encoding:'utf8',env:{PATH:process.env.PATH,PGPASSWORD:'disposable-ci-only'},
  stdio:['pipe','pipe','ignore']
})
psql(`CREATE ROLE ${user} LOGIN PASSWORD '${password}';
  SELECT create_scheduled_entry('fictional-checking','candidate-edit','2034-01-16',5,'Candidate seed',-125);
  SELECT create_scheduled_entry('fictional-checking','outside-horizon','2035-01-01',5,'Outside horizon',-500);
  ` + readFileSync('tests/restricted-pg18-role.sql','utf8').replace(/\bpostgres\b/g,user)
  .replace("USING (account = 'fictional-checking');",
    "USING (account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31');"))
const asApp = query => psql(`SET ROLE ${user}; ${query}`)
const current = () => psql("SELECT delta FROM scheduled_entries WHERE id='candidate-edit';").trim()
const keys = generateKeyPairSync('rsa',{modulusLength:2048})
const cfg = {issuer:'https://fixture-access.example',audience:'candidate',ownerSubject:'owner',
  kid:'ci',pem:keys.publicKey.export({type:'spki',format:'pem'})}
const now = Math.floor(Date.now()/1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = (subject, kid = cfg.kid, signer = keys, claims = {}) => {
  const input = encode({alg:'RS256',typ:'JWT',kid})+'.'+encode({
    iss:cfg.issuer,aud:[cfg.audience],sub:subject,email:'owner@example.invalid',type:'app',
    iat:now,nbf:now,exp:now+600,...claims})
  return input+'.'+sign('sha256',Buffer.from(input),signer.privateKey).toString('base64url')
}
const owner = token('owner'), other = token('non-owner')
const header = 'cf-access-jwt-assertion', localHost = '127.0.0.1:4180'
const dir = mkdtempSync(join(tmpdir(),'candidate-test-'))
let browser, app, target, proxy, dropped = false, dropNext = false, output = '', proxyAssertion = owner
const privateCanaries = [password,owner,other,cfg.pem,cfg.pem.split('\n')[1]]
const bundlePath = join(dir,'trusted.json')
const material = (kid,pair,notBefore=now-60,notAfter=now+600) => ({kid,alg:'RS256',
  pem:pair.publicKey.export({type:'spki',format:'pem'}),notBefore,notAfter})
const previous = material('ci',keys)
const snapshot = (keys,issuedAt=now-60,expiresAt=now+600) => ({keys,issuedAt,expiresAt})
const install = raw => {
  const next = bundlePath+'.next'
  writeFileSync(next,typeof raw === 'string' ? raw : JSON.stringify(raw),{mode:0o600})
  renameSync(next,bundlePath)
}
const initial = snapshot([previous])
try {
  const cert = join(dir,'cert.pem'), key = join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN=candidate.example.test','-keyout',key,'-out',cert],{stdio:'ignore'})
  proxy = createServer({key:readFileSync(key),cert:readFileSync(cert)}, (incoming,res) => {
    const forward = request(target+incoming.url,{method:incoming.method,
      headers:{...incoming.headers,host:localHost,[header]:proxyAssertion}}, upstream => {
      if (dropNext && incoming.method === 'POST' && incoming.url === '/scheduled' && upstream.statusCode === 200) {
        dropNext = false
        dropped = true
        upstream.resume()
        res.writeHead(503)
        res.end()
        return
      }
      res.writeHead(upstream.statusCode,upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error',() => {res.writeHead(502);res.end()})
    incoming.pipe(forward)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  const origin = 'https://candidate.example.test:'+proxy.address().port
  install(initial)
  const {issuer,audience,ownerSubject} = cfg
  const env = {PATH:process.env.PATH,SCHEDULE_APP_PORT:'0',SCHEDULE_GATEWAY_OWNER:'1',
    SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,ownerSubject})}
  const candidate = Object.fromEntries(Object.entries({
    MODE:'synthetic',KEY_BUNDLE:bundlePath,DB_HOST:'127.0.0.1',DB_PORT:port,DB_NAME:'easywind_synthetic',DB_USER:user,
    DB_PASSWORD:password,LOCAL_HOST:localHost,WRITE_ORIGIN:origin
  }).map(([k,v])=>['SCHEDULE_CANDIDATE_'+k,v]))
  const cmd = ['local-register/candidate.mjs']
  const refuse = patch => {
    const childEnv = {...env,...candidate,...patch}
    for (const key in childEnv) if (childEnv[key] === undefined) delete childEnv[key]
    const result = spawnSync(process.execPath,cmd,{env:childEnv,encoding:'utf8',timeout:8000})
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    output += result.stdout + result.stderr
  }
  for (const key of Object.keys(candidate).concat('SCHEDULE_GATEWAY_OWNER','SCHEDULE_GATEWAY_CONFIG')) {
    refuse({[key]:undefined})
  }
  refuse({SCHEDULE_GATEWAY_CONFIG:JSON.stringify(cfg)})
  const ownerEmail = 'owner@example.invalid'
  for (const matcher of [{ownerSubject,ownerEmail},{},{ownerEmail:''},{ownerEmail:' '+ownerEmail},
    {ownerEmail:['owner@example.invalid']},{ownerEmail:'*@example.invalid'}]) {
    refuse({SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,...matcher})})
  }
  install('{bad startup bundle')
  refuse({})
  install(initial)
  refuse({SCHEDULE_STATEMENT_REHEARSAL:'1'})
  refuse({SCHEDULE_CANDIDATE_WRITE_ORIGIN:origin.replace('https:','http:')})
  refuse({SCHEDULE_CANDIDATE_DB_PASSWORD:'wrong-candidate-test-password'})
  psql(`ALTER ROLE ${user} CREATEROLE;`)
  refuse({})
  psql(`ALTER ROLE ${user} NOCREATEROLE;`)
  const create = {SCHEDULE_CANDIDATE_CREATE:'1'}
  refuse(create)
  refuse({SCHEDULE_CANDIDATE_CREATE:'yes'})
  const start = async (extra = {}) => {
    app = spawn(process.execPath,cmd,{env:{...env,...candidate,...extra},stdio:['ignore','pipe','pipe']})
    app.stderr.on('data',chunk=>{output+=chunk})
    app.stdout.on('data',chunk=>{output+=chunk})
    const [line] = await once(app.stdout,'data',{signal:AbortSignal.timeout(8000)})
    target = String(line).trim()
    assert.match(target,/^http:\/\/127\.0\.0\.1:\d+$/)
  }
  const stop = async () => {
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app,'exit',{signal:AbortSignal.timeout(5000)})
      app.kill()
      await exited
    }
  }
  await start()
  const body = {id:'candidate-edit',description:'should not save',date:'2034-01-16',position:'5',delta:'-999'}
  const write = (headers={}, method='PUT', path='/scheduled', data=body) => new Promise((resolve,reject)=>{
    const req = request(target+path,{method,headers:{'Content-Type':'application/json',
      Host:localHost,Origin:origin,[header]:owner,...headers}},res=>{
      res.resume();res.on('end',()=>resolve(res.statusCode))
    })
    req.on('error',reject);req.end(method === 'GET' ? undefined : JSON.stringify(data))
  })
  assert.equal(await write({[header]:other}),403)
  assert.equal(await write({[header]:'', 'Cf-Access-Authenticated-User-Email':'owner@example.invalid'}),403)
  assert.equal(await write({Host:new URL(origin).host,'X-Forwarded-Host':localHost}),403)
  assert.equal(await write({Origin:target,'X-Forwarded-Origin':origin}),403)
  assert.equal(await write({},'POST'),405)
  assert.equal(await write({},'POST','/statement-rehearsal/commit'),404)
  assert.equal(await write({},'GET','/statement-rehearsal.js'),404)
  assert.equal(await write({},'PUT','/scheduled',{...body,id:'outside-horizon'}),404)
  assert.equal(current(),'-125')
  browser = await chromium.launch({args:['--no-proxy-server',
    '--host-resolver-rules=MAP candidate.example.test 127.0.0.1']})
  const open = async () => {
    const page = await browser.newPage({ignoreHTTPSErrors:true})
    assert.equal((await page.goto(origin)).status(),200)
    return page
  }
  const page = await open()
  const row = page.locator('#entries tr').filter({hasText:'Candidate seed'})
  await row.getByRole('button',{name:'Edit'}).click()
  await page.locator('[name=description]').fill('Candidate persisted edit')
  await page.locator('[name=amount]').fill('-3.45')
  await page.getByRole('button',{name:/save/i}).click()
  await page.getByText('Saved to the database.',{exact:true}).waitFor()
  assert.equal(current(),'-345')
  await page.close()
  await stop()
  await start()
  const reopened = await open()
  await reopened.getByText('Candidate persisted edit',{exact:true}).waitFor()
  assert.equal(await reopened.getByText('Outside horizon',{exact:true}).count(),0)
  assert.equal(await reopened.getByText('Other account only',{exact:true}).count(),0)
  assert.equal(await reopened.locator('#statement-rehearsal').count(),0)
  await reopened.close()
  await stop()

  psql(readFileSync('tests/candidate-create-role.sql','utf8'))
  const direct = "('fictional-checking','00000000-0000-4000-8000-000000000001','2034-01-19',10,'Synthetic database check',-400)"
  for (const sql of [
    'INSERT INTO public.scheduled_entries VALUES '+direct,
    'DELETE FROM public.scheduled_entries',
    "INSERT INTO public.scheduled_create_receipts VALUES ('fictional-checking','x','{}')",
    'SELECT original FROM public.scheduled_create_receipts',
    'SELECT * FROM public.workbook_entries',
    'SELECT public.submit_scheduled_create'+direct,
    "SELECT public.candidate_scheduled_create('00000000-0000-4000-8000-000000000001','2035-01-19',10,'Invalid date',-400)"
  ]) assert.throws(()=>asApp(sql))
  await start(create)
  const created = {id:'00000000-0000-4000-8000-000000000001', description:'No unauthorized save',
    date:'2034-01-19',position:'10',delta:'-400'}
  assert.equal(await write({[header]:other},'POST','/scheduled',created),403)
  assert.equal(await write({[header]:''},'POST','/scheduled',created),403)
  assert.equal(await write({Origin:target},'POST','/scheduled',created),403)
  assert.equal(await write({},'POST','/scheduled',{...created,account:'other-checking'}),400)
  assert.equal(await write({},'POST','/statement-rehearsal/commit',created),404)
  const counts = () => psql(`SELECT
    (SELECT count(*) FROM scheduled_entries WHERE description='Candidate retry bill'),
    (SELECT count(*) FROM scheduled_create_receipts WHERE account='fictional-checking'
      AND original->>'description'='Candidate retry bill'),
    (SELECT count(*) FROM scheduled_entries WHERE id='${created.id}');`).trim()
  assert.equal(counts(),'0|0|0')
  const retryPage = await open()
  await retryPage.locator('[name=date]').fill('2034-01-19')
  await retryPage.locator('[name=description]').fill('Candidate retry bill')
  await retryPage.locator('[name=amount]').fill('-4.00')
  dropNext = true
  await retryPage.getByRole('button',{name:'Save new entry'}).click()
  await retryPage.getByText(/Save not confirmed/).waitFor()
  assert.equal(dropped,true)
  assert.equal(await retryPage.locator('[name=amount]').isDisabled(),true)
  assert.equal(counts(),'1|1|0')
  const retryId = await retryPage.evaluate(() =>
    JSON.parse(sessionStorage.getItem('scheduled-create:fictional-checking')).id)
  await stop()
  await start(create)
  await retryPage.reload()
  await retryPage.getByRole('button',{name:'Retry same save'}).click()
  await retryPage.getByText('Saved to the database.',{exact:true}).waitFor()
  assert.equal(await retryPage.getByText('Candidate retry bill',{exact:true}).count(),1)
  assert.equal(await retryPage.locator('[name=amount]').isEnabled(),true)
  assert.equal(await write({},'POST','/scheduled',{...created,id:retryId}),409)
  assert.equal(counts(),'1|1|0')
  const fresh = await open()
  await fresh.getByText('Candidate retry bill',{exact:true}).waitFor()
  assert.equal(await fresh.locator('#statement-rehearsal').count(),0)
  const nextKeys = generateKeyPairSync('rsa',{modulusLength:2048})
  const next = material('next',nextKeys,now-50)
  const rotated = token('owner','next',nextKeys)
  privateCanaries.push(rotated,next.pem,next.pem.split('\n')[1])
  const get = (assertion,path='/') => write({[header]:assertion},'GET',path)
  assert.equal(await get(rotated),403)
  const overlap = snapshot([{...previous,notBefore:now-50},next],now-50)
  install(overlap)
  assert.equal(await get(owner),200)
  proxyAssertion = rotated
  const rotationPage = await open()
  await rotationPage.getByText('Candidate retry bill',{exact:true}).waitFor()
  await rotationPage.close()
  for (const claims of [{iss:'https://different.example'},{aud:['different']},{sub:'different'}]) {
    assert.equal(await get(token('owner','next',nextKeys,claims)),403)
  }
  const assertDenied = async () => {
    for (const path of ['/','/register.js','/exact-usd.js','/register-state']) {
      assert.equal(await get(rotated,path),403)
    }
    assert.equal(await write({[header]:rotated}),403)
    assert.equal(await write({[header]:rotated},'POST','/scheduled',created),403)
    assert.equal(current(),'-345')
    assert.equal(counts(),'1|1|0')
  }
  const retirement = snapshot([{...next,notBefore:now-40}],now-40)
  install(retirement)
  assert.equal(await get(owner),403)
  assert.equal(await get(rotated),200)
  const freshSnapshot = (keys,expiresAt) => snapshot(keys,now-30,expiresAt)
  for (const bad of [
    overlap, // previously valid but superseded (rollback)
    {...retirement,expiresAt:now+599}, // conflicting contents at same issuedAt
    freshSnapshot([next],now-1), // expired bundle
    '{bad refresh LOG-CANARY', 'x'.repeat(8193),
    freshSnapshot([{...next,notBefore:now-30,alg:'PS256'}]),
    freshSnapshot([{...next,notBefore:now-30},{...next,notBefore:now-30}]),
    freshSnapshot([{...next,notBefore:now-30}],now+8*86400)
  ]) {
    install(bad)
    await assertDenied()
  }
  rmSync(bundlePath)
  await assertDenied()
  const timed = snapshot([{...next,notBefore:now-20,notAfter:now-1},
    {...previous,notBefore:now+300}],now-20)
  install(timed)
  assert.equal(await get(rotated),403)
  assert.equal(await get(owner),403)
  install(snapshot([{...next,notBefore:now-10}],now-10))
  assert.equal(await get(rotated),200)
  assert.equal(await get(owner),403)
  await stop()
  await start({...create,SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,ownerEmail})})
  const emailOwner = token('synthetic-human','next',nextKeys)
  privateCanaries.push(emailOwner,ownerEmail,'synthetic-human','nonowner@example.invalid')
  assert.equal(await get(emailOwner),200)
  for (const claims of [{email:'nonowner@example.invalid'},{email:undefined},{email:'OWNER@example.invalid'},
    {aud:['different']},{iss:'https://different.example'},{type:'org'},{exp:now},{sub:undefined},
    {sub:' '},{sub:'\\u0000'},{sub:'',email:undefined,nbf:undefined,common_name:'machine.access'},
    {common_name:'machine.access'}]) {
    const denied = token('synthetic-human','next',nextKeys,claims)
    privateCanaries.push(denied)
    assert.equal(await get(denied),403)
    assert.equal(await write({[header]:denied}),403)
  }
  assert.equal(await get(token('synthetic-human','next',keys)),403)
  assert.equal(await write({[header]:'','Cf-Access-Authenticated-User-Email':ownerEmail},'GET','/'),403)
  assert.equal(current(),'-345')
  proxyAssertion = emailOwner
  const emailPage = await open()
  await emailPage.getByText('Candidate retry bill',{exact:true}).waitFor()
  assert.ok(!emailPage.url().includes(ownerEmail))
  assert.ok(!(await emailPage.locator('body').innerText()).includes(ownerEmail))
  await emailPage.close()
  console.log('Candidate explicit signed-email owner allowed; invalid identities refused by HTTP with prior state unchanged.')
  console.log('Candidate generated-key overlap, retirement, timed eligibility, invalid/stale/missing refresh, recovery and route protection verified.')
  console.log('Candidate HTTPS Chromium edit, restricted create, lost response, field lock, fresh-process replay, conflict, and direct-write denials verified.')
} finally {
  await browser?.close()
  if (app && app.exitCode === null && app.signalCode === null) app.kill()
  proxy?.close()
  rmSync(dir,{recursive:true,force:true})
  assert.ok([...privateCanaries,'LOG-CANARY'].every(value=>!output.includes(value)), 'Test secret appeared in app output')
}
