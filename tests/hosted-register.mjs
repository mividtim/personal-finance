import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {createHash, generateKeyPairSync, randomBytes, sign, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync, readdirSync, realpathSync, mkdtempSync, rmSync, writeFileSync, statSync} from 'node:fs'
import {request} from 'node:https'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {chromium} from 'playwright'

const image = 'postgres:18.7-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0'
const database = 'easywind_synthetic'
const reader = 'easywind_candidate_read'
const editor = 'easywind_candidate_edit'
const random = () => randomBytes(20).toString('hex')
const readPassword = random()
const editPassword = random()
const adminPassword = random()
const root = resolve(process.env.HOSTED_TEST_SCRATCH ?? tmpdir())
const dir = mkdtempSync(join(root, 'per-115-'))
const output = join(dir, 'output')
const tools = resolve(process.argv[2] ?? '')
const crt = join(dir, 'cert.pem')
const key = join(dir, 'key.pem')
const authority = 'register.fixture.invalid'
const issuer = 'https://access.fixture.invalid'
const audience = 'synthetic-register'
const subject = 'synthetic:owner'
const keys = generateKeyPairSync('rsa', {modulusLength: 2048})
const now = Math.floor(Date.now() / 1000)
const header = 'cf-access-jwt-assertion'
const icon = '/icons/easy-wind-preview-v1.svg'
const secretMemo = 'Synthetic edit ' + random()
let stage = 'initialization', container, app, browser, origin, port, identity
let appOutput = ''

function command(program, args, input, cwd) {
  const result = spawnSync(program, args, {input, cwd, encoding: 'utf8', timeout: 120_000})
  if (result.status !== 0) throw new Error(program + ' failed')
  return result.stdout.trim()
}
const docker = (args, input) => command('docker', args, input)
const admin = sql => docker(['exec', '-i', container, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
  '-U', 'fixture_admin', '-d', database], sql)
const pass = detail => process.stdout.write('PASS ' + detail + '\n')
const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function assertion(sub) {
  const message = encode({alg: 'RS256', kid: 'fixture'}) + '.' + encode({
    iss: issuer, aud: [audience], sub, email: 'owner@fixture.invalid', type: 'app', iat: now, nbf: now, exp: now + 900,
  })
  return message + '.' + sign('sha256', Buffer.from(message), keys.privateKey).toString('base64url')
}
const owner = assertion(subject)

function call(path, {method = 'GET', headers = {}, data, authenticated = true} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', servername: authority, port, ca: readFileSync(crt), path, method,
      headers: {Host: new URL(origin).host, ...(authenticated ? {[header]: owner} : {}), ...headers},
      signal: AbortSignal.timeout(8000),
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function checkBoot(stageFile, ageKey, expectSuccess = true) {
  const child = spawn(process.execPath, [new URL('./hosted-entry-listener.mjs', import.meta.url).pathname,
    output, crt, key, String(port)], {
    env: {RELEASE_STAGE: stageFile.split('.')[0], ...(ageKey ? {SOPS_AGE_KEY: ageKey} : {})},
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  app = child
  child.stderr.on('data', chunk => { appOutput += chunk })
  const outcome = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString().trim()),
    once(child, 'close').then(([code]) => code),
    delay(6000, 'timeout', {ref: false}),
  ])
  assert.equal(outcome, expectSuccess ? 'ready' : 1)
  if (!expectSuccess) app = undefined
}

async function stop() {
  if (!app) return
  const stopped = once(app, 'close')
  app.kill()
  await stopped
  app = undefined
}

const loginSettings = [
  'log_statement = none', 'log_duration = off', 'log_min_duration_statement = -1',
  'log_min_duration_sample = -1', 'log_transaction_sample_rate = 0',
  'log_parameter_max_length = 0', 'log_parameter_max_length_on_error = 0',
  'log_error_verbosity = terse', 'log_min_messages = error', 'log_min_error_statement = panic',
]
try {
  stage = 'identity-free build'
  command(process.execPath, ['hosted/build.mjs', join(tools, 'sops'), output])
  const fn = join(output, 'functions/index.func')
  const vc = JSON.parse(readFileSync(join(fn, '.vc-config.json')))
  assert.equal(vc.handler, 'hosted/entry.mjs')
  assert.equal(vc.runtime, 'nodejs24.x')
  assert.equal(vc.launcherType, 'Nodejs')
  assert.equal(vc.architecture, 'x86_64')
  assert.equal(vc.shouldAddHelpers, false)
  const packagedSops = join(fn, 'release-config/bin/sops')
  assert.ok(statSync(packagedSops).mode & 0o111)
  assert.equal(command(packagedSops, ['--version']).split('\n')[0], 'sops 3.12.2')
  for (const path of ['register-state', 'scheduled', 'register.js', 'exact-usd.js', icon.slice(1)]) {
    assert.equal(realpathSync(join(output, 'functions', path + '.func')), fn)
  }
  const configDir = join(fn, 'config')
  const ciphertext = readdirSync(configDir).sort()
  assert.equal(ciphertext.length, 3)
  const stageFile = ciphertext[0]
  const generated = command(join(tools, 'age-keygen'), [])
  identity = generated.match(/^AGE-SECRET-KEY-1[A-Z0-9]{58}$/m)?.[0]
  const recipient = generated.match(/^# public key: (age1[0-9a-z]{58})$/m)?.[1]
  assert.ok(identity && recipient)
  pass('Build Output v3 Node entry, symlink routes, three ciphertexts and pinned executable SOPS')

  stage = 'isolated PostgreSQL 18 TLS fixture'
  command('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + authority, '-addext', 'subjectAltName=DNS:' + authority + ',IP:127.0.0.1',
    '-keyout', key, '-out', crt])
  const certificate = readFileSync(crt, 'utf8')
  container = docker(['run', '--detach', '--publish', '127.0.0.1::5432',
    '-e', 'POSTGRES_USER=fixture_admin', '-e', 'POSTGRES_DB=' + database,
    '-e', 'POSTGRES_PASSWORD=' + adminPassword, image])
  const pgPort = docker(['port', container, '5432/tcp']).split(':').at(-1)
  for (let attempt = 0; ; attempt++) {
    try {
      if (admin("SELECT current_setting('listen_addresses') = '*' AND current_setting('server_version_num')::int / 10000 = 18;") === 't') break
    } catch {}
    if (attempt === 59) throw new Error('PostgreSQL fixture unavailable')
    await delay(250)
  }
  for (const [name, contents] of [['server.key', readFileSync(key)], ['server.crt', certificate], ['pg_hba.conf',
    'local all fixture_admin trust\nhostssl ' + database + ' ' + reader + ',' + editor +
    ' all scram-sha-256\nhost all all all reject\n']]) {
    docker(['exec', '-i', '-u', 'postgres', container, 'sh', '-c',
      'umask 077; cat > "$PGDATA/' + name + '"'], contents)
  }
  admin("ALTER SYSTEM SET ssl = 'on'; SELECT pg_reload_conf();")
  for (let attempt = 0; admin('SHOW ssl;') !== 'on'; attempt++) {
    if (attempt === 59) throw new Error('PostgreSQL TLS unavailable')
    await delay(100)
  }
  for (const file of ['db/001.sql', 'db/002-scheduled-entries.sql', 'db/003-scheduled-create-receipts.sql',
    'db/004-statement-close.sql', 'db/005-check-cutoff.sql', 'local-register/fixtures.sql']) admin(source(file))
  admin(`
    SELECT create_scheduled_entry('fictional-checking','exact','2034-01-18',9007199254740994,
      'Exact fictional entry',9007199254740993);
    SELECT create_scheduled_entry('fictional-checking','edit-me','2034-02-08',2,'Fictional edit',-101);
    CREATE ROLE ${reader} LOGIN NOINHERIT PASSWORD '${readPassword}';
    CREATE ROLE ${editor} LOGIN NOINHERIT PASSWORD '${editPassword}';
  `)
  admin(source('tests/restricted-pg18-role.sql').replace(/\bpostgres\b/g, editor))
  admin(`
    GRANT CONNECT ON DATABASE ${database} TO ${reader};
    GRANT USAGE ON SCHEMA public TO ${reader};
    GRANT EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) TO ${reader};
    GRANT SELECT ON scheduled_entries,checkpoints,statement_close_provenance TO ${reader};
    ALTER POLICY fixture_schedule ON scheduled_entries TO ${reader},${editor};
    ALTER POLICY fixture_checkpoint ON checkpoints TO ${reader};
    ALTER POLICY fixture_close ON statement_close_provenance TO ${reader};
    REVOKE EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) FROM ${editor};
    REVOKE SELECT ON checkpoints,statement_close_provenance FROM ${editor};
    ${[reader, editor].flatMap(role => loginSettings.map(setting =>
      'ALTER ROLE ' + role + ' IN DATABASE ' + database + ' SET ' + setting + ';')).join('\n')}
  `)
  assert.equal(admin(`SELECT
    NOT has_function_privilege('${reader}', 'edit_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE')
    AND NOT has_any_column_privilege('${reader}', 'scheduled_entries', 'UPDATE')
    AND NOT has_table_privilege('${editor}', 'workbook_entries', 'SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_function_privilege('${editor}', 'create_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE');`), 't')
  pass('PostgreSQL 18 requires TLS and restricts the separate read and edit roles')

  stage = 'packaged SOPS cold boot'
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  origin = 'https://' + authority + ':' + port
  const db = (role, password) => 'postgresql://' + role + ':' + password + '@127.0.0.1:' + pgPort + '/' + database
  const config = {
    schemaVersion: 2, target: stageFile,
    database: {connectionUrl: db(reader, readPassword)},
    auth: {mode: 'signed-owner', ownerSubject: subject},
    assets: {faviconUrl: icon}, features: {forecastRead: false},
    fixtureHosting: {issuer, audience, origin, kid: 'fixture',
      publicKey: keys.publicKey.export({type: 'spki', format: 'pem'}), expiresAt: now + 900,
      editConnectionUrl: db(editor, editPassword), databaseCa: certificate},
  }
  function installFixture() {
    const encrypted = command(packagedSops, ['encrypt', '--age', recipient, '--input-type', 'json',
      '--output-type', 'json', '--filename-override', 'release.sops.json'], JSON.stringify(config), dir)
    assert.ok([readPassword, editPassword, identity].every(value => !encrypted.includes(value)))
    writeFileSync(join(configDir, stageFile), encrypted)
  }
  installFixture()
  await checkBoot(stageFile, undefined, false)
  config.features.forecastRead = true
  installFixture()
  await checkBoot(stageFile, identity, false)
  config.features.forecastRead = false
  installFixture()
  await checkBoot(stageFile, identity)
  pass('Missing age identity and enabled future feature stop startup, valid encrypted fixture boots')

  stage = 'native header admission and defaults'
  const snapshot = await call('/register-state?statement=2034-01-15')
  assert.equal(snapshot.status, 200)
  const state = JSON.parse(snapshot.body)
  assert.equal(state.entries[0].delta, '9007199254740993')
  assert.equal(state.entries[0].position, '9007199254740994')
  assert.equal(state.closes[0].balance, '-9007199254741001')
  assert.ok(!snapshot.body.includes('other-only'))
  const write = {
    method: 'PUT', headers: {Origin: origin, 'Content-Type': 'application/json'},
    data: JSON.stringify({id: 'edit-me', date: '2034-02-08', position: '2', delta: '-102', description: secretMemo}),
  }
  const forbidden = [
    call('/', {authenticated: false, headers: {'x-vercel-oidc-token': owner, 'x-forwarded-host': authority}}),
    call('/register-state', {headers: {[header]: assertion('synthetic:other')}}),
    call('/register-state', {headers: {[header]: [owner, owner]}}),
    call('/scheduled', {...write, headers: {...write.headers, Origin: 'https://other.fixture.invalid'}}),
    call('/scheduled', {...write, headers: {'Content-Type': 'application/json'}}),
    call('/scheduled', {...write, headers: {...write.headers, Host: 'generated.vercel.app', 'X-Forwarded-Host': authority}}),
    call(icon, {authenticated: false}),
  ]
  assert.ok((await Promise.all(forbidden)).every(r => r.status === 403 && r.headers['cache-control'] === 'no-store'))
  assert.equal((await call('/scheduled', {...write, method: 'POST'})).status, 405)
  assert.equal((await call('/scheduled', {...write, data: '{"id":'})).status, 400)
  assert.equal((await call('/scheduled', {...write, data: JSON.stringify({memo: 'x'.repeat(2048)})})).status, 400)
  assert.equal((await call('/statement-import/preview', {...write, method: 'POST'})).status, 404)
  assert.equal((await call('/saved-statement-closes')).status, 404)
  assert.equal((await call('/register-state?statement=2034-01-15&end=2034-02-09')).status, 400)
  assert.equal((await call('/scheduled', {...write, data: write.data.replace('edit-me', 'other-only')})).status, 503)
  assert.equal((await call('/register-state?statement=2034-01-15')).body, snapshot.body)
  pass('Exact strings 9007199254740993 cents and -9007199254741001 close, denied mutations leave rows unchanged')

  stage = 'Chromium edits through packaged HTTPS entry'
  const spki = new X509Certificate(certificate).publicKey.export({type: 'spki', format: 'der'})
  browser = await chromium.launch({
    ...(process.env.HOSTED_TEST_CHROMIUM ?
      {executablePath: process.env.HOSTED_TEST_CHROMIUM} : {channel: 'chromium'}),
    args: ['--no-proxy-server', '--host-resolver-rules=MAP ' + authority + ' 127.0.0.1, MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64')],
  })
  const page = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  stage = 'Chromium decodes the linked favicon through packaged HTTPS entry'
  const svgServed = once(app.stdout, 'data', {signal: AbortSignal.timeout(12_000)}).catch(() => [])
  {
    const navigation = await page.goto(origin + '/?statement=2034-01-15')
    assert.equal(navigation.status(), 200)
    assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), icon)
    // Decode the page's favicon resource in Chromium even when a browser mode
    // omits its own tab-icon fetch.
    await page.evaluate(async () => {
      const image = new Image()
      image.src = document.querySelector('link[rel=icon]').href
      await image.decode()
    })
    const [served] = await svgServed
    assert.ok(served?.toString().includes('svg served'))
  }
  const svg = await call(icon)
  assert.equal(svg.status, 200)
  assert.match(svg.headers['content-type'], /^image\/svg\+xml/)
  assert.match(svg.body, /<svg\b/)
  stage = 'Chromium edits and recomputes the packaged register'
  await page.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.09 ·'))
  await page.getByRole('button', {name: 'Edit Fictional edit'}).click()
  await page.locator('#entry input[name=description]').fill(secretMemo)
  await page.locator('#entry input[name=amount]').fill('-1.02')
  const saved = page.waitForResponse(r => r.url() === origin + '/scheduled' && r.request().method() === 'PUT')
  await page.locator('#save').click()
  assert.equal((await saved).status(), 200)
  await page.getByRole('button', {name: 'Edit ' + secretMemo}).waitFor()
  await page.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.10 ·'))
  pass('Chromium ' + browser.version() + ' decodes the linked SVG, saves -102 cents and projects -110 cents')
  await page.close()

  stage = 'read saved edit and projection after restart before any replay'
  await stop()
  await checkBoot(stageFile, identity)
  const persisted = await call('/scheduled')
  assert.equal(persisted.status, 200)
  const persistedRows = JSON.parse(persisted.body)
  assert.equal(persistedRows.length, state.entries.length)
  const editedRows = persistedRows.filter(row => row.id === 'edit-me')
  assert.equal(editedRows.length, 1)
  assert.equal(editedRows[0].delta, '-102')
  assert.equal(editedRows[0].description, secretMemo)
  const restartedPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await restartedPage.goto(origin + '/?statement=2034-01-15')).status(), 200)
  await restartedPage.getByRole('button', {name: 'Edit ' + secretMemo}).waitFor()
  await restartedPage.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.10 ·'))
  pass('Before replay, a fresh process serves the saved -102 cents with unchanged row count and Chromium projects -110 cents')
  await browser.close()
  browser = undefined

  stage = 'repeat edit and verify request teardown'
  assert.equal((await call('/scheduled', write)).status, 200)
  const replayed = await call('/scheduled')
  assert.equal(replayed.status, 200)
  assert.deepEqual(JSON.parse(replayed.body), persistedRows)
  assert.equal(admin("SELECT delta FROM scheduled_entries WHERE id = 'other-only';"), '-999999')
  assert.equal(admin(`SELECT count(*) FROM pg_stat_activity WHERE usename IN ('${reader}','${editor}');`), '0')
  const forbiddenBytes = [readPassword, editPassword, adminPassword, identity, owner, secretMemo]
  const dbLogs = spawnSync('docker', ['logs', container], {encoding: 'utf8', timeout: 10_000})
  assert.equal(dbLogs.status, 0)
  const logs = appOutput + dbLogs.stdout + dbLogs.stderr
  assert.ok(forbiddenBytes.every(value => !logs.includes(value)))
  for (const entry of readdirSync(fn, {recursive: true, withFileTypes: true})) {
    if (entry.isFile()) {
      const bytes = readFileSync(join(entry.parentPath, entry.name))
      assert.ok(forbiddenBytes.every(value => !bytes.includes(value)))
    }
  }
  pass('Identical PUT leaves exactly one edited row and all rows unchanged, connections close, canaries absent')
} catch (error) {
  process.stderr.write('FAIL ' + stage + ' (' + (error.code ?? error.name) + ')\n')
  process.exitCode = 1
} finally {
  await browser?.close()
  await stop()
  if (container) docker(['rm', '-f', '-v', container])
  rmSync(dir, {recursive: true, force: true})
}
