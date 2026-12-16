import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {generateKeyPairSync, randomBytes, sign} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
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
const current = () => psql("SELECT delta FROM scheduled_entries WHERE id='candidate-edit';").trim()
const keys = generateKeyPairSync('rsa',{modulusLength:2048})
const cfg = {issuer:'https://fixture-access.example',audience:'candidate',ownerSubject:'owner',
  kid:'ci',pem:keys.publicKey.export({type:'spki',format:'pem'})}
const now = Math.floor(Date.now()/1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = subject => {
  const input = encode({alg:'RS256',typ:'JWT',kid:cfg.kid})+'.'+encode({
    iss:cfg.issuer,aud:[cfg.audience],sub:subject,email:'owner@example.invalid',type:'app',
    iat:now,nbf:now,exp:now+600})
  return input+'.'+sign('sha256',Buffer.from(input),keys.privateKey).toString('base64url')
}
const owner = token('owner'), other = token('non-owner')
const header = 'cf-access-jwt-assertion', localHost = '127.0.0.1:4180'
const dir = mkdtempSync(join(tmpdir(),'candidate-test-'))
let browser, app, target, proxy, output = ''
try {
  const cert = join(dir,'cert.pem'), key = join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN=candidate.example.test','-keyout',key,'-out',cert],{stdio:'ignore'})
  proxy = createServer({key:readFileSync(key),cert:readFileSync(cert)}, (incoming,res) => {
    const forward = request(target+incoming.url,{method:incoming.method,
      headers:{...incoming.headers,host:localHost,[header]:owner}}, upstream => {
      res.writeHead(upstream.statusCode,upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error',() => {res.writeHead(502);res.end()})
    incoming.pipe(forward)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  const origin = 'https://candidate.example.test:'+proxy.address().port
  const env = {PATH:process.env.PATH,SCHEDULE_APP_PORT:'0',SCHEDULE_GATEWAY_OWNER:'1',
    SCHEDULE_GATEWAY_CONFIG:JSON.stringify(cfg)}
  const candidate = Object.fromEntries(Object.entries({
    MODE:'synthetic',DB_HOST:'127.0.0.1',DB_PORT:port,DB_NAME:'easywind_synthetic',DB_USER:user,
    DB_PASSWORD:password,LOCAL_HOST:localHost,WRITE_ORIGIN:origin
  }).map(([k,v])=>['SCHEDULE_CANDIDATE_'+k,v]))
  const cmd = ['local-register/candidate.mjs']
  const refuse = patch => {
    const childEnv = {...env,...candidate,...patch}
    for (const key in childEnv) if (childEnv[key] === undefined) delete childEnv[key]
    const result = spawnSync(process.execPath,cmd,{env:childEnv,encoding:'utf8',timeout:8000})
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    output += result.stderr
  }
  for (const key of Object.keys(candidate).concat('SCHEDULE_GATEWAY_OWNER','SCHEDULE_GATEWAY_CONFIG')) {
    refuse({[key]:undefined})
  }
  refuse({SCHEDULE_STATEMENT_REHEARSAL:'1'})
  refuse({SCHEDULE_CANDIDATE_WRITE_ORIGIN:origin.replace('https:','http:')})
  refuse({SCHEDULE_CANDIDATE_DB_PASSWORD:'wrong-candidate-test-password'})
  psql(`ALTER ROLE ${user} CREATEROLE;`)
  refuse({})
  psql(`ALTER ROLE ${user} NOCREATEROLE;`)
  const start = async () => {
    app = spawn(process.execPath,cmd,{env:{...env,...candidate},stdio:['ignore','pipe','pipe']})
    app.stderr.on('data',chunk=>{output+=chunk})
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
  console.log('Candidate startup refusals, denied writes, HTTPS Chromium edit, restricted scope and fresh process persistence verified.')
} finally {
  await browser?.close()
  if (app && app.exitCode === null && app.signalCode === null) app.kill()
  proxy?.close()
  rmSync(dir,{recursive:true,force:true})
  assert.ok([password,owner,other].every(value=>!output.includes(value)), 'Test secret appeared in app output')
}
