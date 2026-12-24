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
const forecaster = 'easywind_candidate_forecast'
const capability = 'public.candidate_forecast_snapshot(text,date,date,date,date)'
const random = () => randomBytes(20).toString('hex')
const readPassword = random()
const editPassword = random()
const forecastPassword = random()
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
const privatePosting = 'Raw posting ' + random()
const privateSource = 'private-source-' + random()
const otherMemo = 'Other account ' + random()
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
const activityClosed = () => assert.equal(admin(`SELECT count(*) FROM pg_stat_activity
  WHERE usename IN ('${reader}', '${editor}', '${forecaster}');`), '0')
const dataSnapshot = () => admin([
  'accounts', 'checkpoints', 'transfers', 'workbook_entries', 'scheduled_entries', 'scheduled_create_receipts',
  'statement_close_provenance', 'check_intent', 'check_observation', 'csv_period_batches',
].map(table => `SELECT row_to_json(t)::text || ':' || t.xmin::text FROM public.${table} t ORDER BY 1;`).join('\n'))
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
  child.stdout.on('data', chunk => { appOutput += chunk })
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
  for (const path of ['register-state', 'saved-statement-closes', 'scheduled', 'register.js', 'exact-usd.js', icon.slice(1)]) {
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
    'local all fixture_admin trust\nhostssl ' + database + ' ' + [reader, editor, forecaster].join(',') +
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
    'db/004-statement-close.sql', 'db/005-check-cutoff.sql', 'db/006-csv-period.sql',
    'db/007-scheduled-cancellation.sql', 'local-register/fixtures.sql']) admin(source(file))
  admin(`
    SELECT create_scheduled_entry('fictional-checking','exact','2034-01-18',9007199254740994,
      'Exact fictional entry',9007199254740993);
    SELECT create_scheduled_entry('fictional-checking','edit-me','2034-02-08',2,'Fictional edit',-101);
    CREATE ROLE ${reader} LOGIN NOINHERIT PASSWORD '${readPassword}';
    CREATE ROLE ${editor} LOGIN NOINHERIT PASSWORD '${editPassword}';
    CREATE ROLE ${forecaster} LOGIN NOINHERIT PASSWORD '${forecastPassword}';
  `)
  admin(source('tests/restricted-pg18-role.sql').replace(/\bpostgres\b/g, editor))
  admin(`
    GRANT CONNECT ON DATABASE ${database} TO ${reader},${forecaster};
    GRANT USAGE ON SCHEMA public TO ${reader},${forecaster};
    GRANT EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) TO ${reader};
    GRANT SELECT ON scheduled_entries,checkpoints,statement_close_provenance TO ${reader};
    ALTER POLICY fixture_schedule ON scheduled_entries TO ${reader},${editor};
    ALTER POLICY fixture_checkpoint ON checkpoints TO ${reader};
    ALTER POLICY fixture_close ON statement_close_provenance TO ${reader};
    REVOKE EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) FROM ${editor};
    REVOKE SELECT ON checkpoints,statement_close_provenance FROM ${editor};
    ${[reader, editor, forecaster].flatMap(role => loginSettings.map(setting =>
      'ALTER ROLE ' + role + ' IN DATABASE ' + database + ' SET ' + setting + ';')).join('\n')}
  `)
  assert.equal(admin(`SELECT
    NOT has_function_privilege('${reader}', 'edit_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE')
    AND NOT has_any_column_privilege('${reader}', 'scheduled_entries', 'UPDATE')
    AND NOT has_table_privilege('${editor}', 'workbook_entries', 'SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_function_privilege('${editor}', 'create_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE');`), 't')
  pass('PostgreSQL ' + admin('SHOW server_version;') + ' requires TLS and restricts the separate read and edit roles')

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
    assert.ok([readPassword, editPassword, forecastPassword, identity].every(value => !encrypted.includes(value)))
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
  pass('Missing age identity and enabled forecast without its scoped connection stop startup, valid encrypted fixture boots')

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
  assert.equal(await page.locator('#forecast-range, #saved-close-picker').count(), 0)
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
  await restartedPage.close()

  stage = 'repeat edit and verify request teardown'
  assert.equal((await call('/scheduled', write)).status, 200)
  const replayed = await call('/scheduled')
  assert.equal(replayed.status, 200)
  assert.deepEqual(JSON.parse(replayed.body), persistedRows)
  assert.equal(admin("SELECT delta FROM scheduled_entries WHERE id = 'other-only';"), '-999999')
  activityClosed()
  pass('Identical PUT leaves exactly one edited row and all rows unchanged, connections close')

  stage = 'synthetic approved close and dedicated capability grants'
  admin(source('db/optional/candidate-forecast-read.sql'))
  admin(`
    INSERT INTO checkpoints (account, through_day, balance) VALUES
      ('fictional-checking','2034-11-30',120000), ('fictional-other','2034-11-30',33333);
    SELECT approve_statement_close('fictional-checking','2034-12-01','2034-12-31','fixture','dec',120000);
    SELECT approve_statement_close('fictional-other','2034-12-01','2034-12-31','fixture','other-dec',33333);
    SELECT create_scheduled_entry('fictional-checking','mailed-check','2034-12-29',1,'Mailed check',-25000);
    SELECT create_scheduled_entry('fictional-other','unrelated-credit','2035-01-05',1,'${otherMemo}',999999);
    SELECT record_check_intent('fictional-checking','mailed-check','2035-01-05');
    GRANT EXECUTE ON FUNCTION ${capability} TO ${forecaster};
  `)
  assert.equal(admin(`SELECT has_function_privilege('${forecaster}', '${capability}', 'EXECUTE')
    AND NOT has_function_privilege('${reader}', '${capability}', 'EXECUTE')
    AND NOT has_function_privilege('${editor}', '${capability}', 'EXECUTE')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND has_any_column_privilege('${forecaster}', oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND has_table_privilege('${forecaster}', oid, 'DELETE,TRUNCATE,TRIGGER'))
    AND NOT has_function_privilege('${forecaster}', 'edit_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE');`), 't')
  const fixed = await call('/register-state')
  assert.equal(fixed.status, 200)
  const fixedPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await fixedPage.goto(origin + '/')).status(), 200)
  await fixedPage.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending '))
  const fixedSummary = await fixedPage.locator('#forecast').textContent()
  await fixedPage.close()
  const beforeRange = dataSnapshot()
  await stop()

  stage = 'packaged typed forecast configuration'
  const forecast = {connectionUrl: db(forecaster, forecastPassword),
    account: 'fictional-checking', firstClose: '2033-12-31', lastDay: '2035-12-31'}
  for (const bad of [
    forecast, // A connection alone cannot activate the feature.
    {...forecast, account: 'fictional-other'},
    {...forecast, connectionUrl: db(reader, readPassword)},
    {...forecast, connectionUrl: db(editor, editPassword)},
    {...forecast, connectionUrl: forecast.connectionUrl.replace('127.0.0.1', 'database.fixture.invalid')},
  ]) {
    config.features.forecastRead = bad !== forecast
    config.fixtureHosting.forecast = bad
    installFixture()
    await checkBoot(stageFile, identity, false)
  }
  config.features.forecastRead = true
  config.fixtureHosting.forecast = {...forecast, lastDay: '2035-12-30'}
  installFixture()
  await checkBoot(stageFile, identity)
  const approvedCloses = '/saved-statement-closes'
  const ranged = (end, close = '2034-12-31') => '/register-state?statement=' + close + '&end=' + end
  const unavailable = {error: 'Database operation could not be confirmed.'}
  const refused = {error: 'Invalid or unavailable forecast range.'}
  async function expectError(path, status, body, options) {
    const result = await call(path, options)
    assert.equal(result.status, status)
    assert.equal(result.headers['cache-control'], 'no-store')
    if (body) assert.deepEqual(JSON.parse(result.body), body)
  }
  await expectError(approvedCloses, 503, unavailable)
  await expectError(ranged('2035-01-05'), 400, refused)
  activityClosed()
  await stop()
  config.fixtureHosting.forecast = forecast
  installFixture()
  await checkBoot(stageFile, identity)
  pass('Invalid or reused login and foreign account rejected at boot. Mismatched date scope refused by PostgreSQL')

  stage = 'signed Chromium forecast through packaged HTTPS entry'
  const rangePage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  const summary = rangePage.locator('#forecast')
  const picker = rangePage.getByRole('combobox', {name: 'Saved statement close'})
  async function applyRange(close, end, expected) {
    await picker.selectOption(close)
    await rangePage.getByLabel('Forecast end date').fill(end)
    await rangePage.getByRole('button', {name: 'Apply date range'}).click()
    await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, expected)
  }
  assert.equal((await rangePage.goto(origin + '/')).status(), 200)
  assert.equal(await rangePage.evaluate(() => location.protocol), 'https:')
  await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, fixedSummary)
  assert.equal((await call('/register-state')).body, fixed.body)
  assert.equal((await call(approvedCloses)).body,
    JSON.stringify([{date: '2034-12-31', balance: '120000'}, {date: '2034-01-15', balance: '-9007199254741001'}]))
  const low = 'Ending $950.00 · Low $950.00 · Below reserve'
  await applyRange('2034-12-31', '2035-01-05', low)
  assert.match(await rangePage.locator('#opening-status').textContent(), /Opening \$1,200\.00.*Forecast starts 2035-01-01/)
  assert.match(await rangePage.locator('#default-horizon').textContent(), /Reserve \$1,000\.00/)
  assert.match(await rangePage.locator('#check-list').textContent(), /mailed-check.*Outstanding.*2035-01-05/)
  assert.equal(await rangePage.getByRole('button', {name: /^Edit /}).count(), 0)
  assert.equal(await rangePage.locator('#entry').isVisible(), false)
  const rangeState = (date, state, amount, close = '2034-12-31', balance = '120000') => ({
    entries: [], checks: [{id: 'mailed-check', state, date, delta: amount}],
    needsReview: false, closes: [{date: close, balance}],
  })
  const outstanding = await call(ranged('2035-01-05'))
  assert.equal(outstanding.status, 200)
  assert.deepEqual(JSON.parse(outstanding.body), rangeState('2035-01-05', 'outstanding', '-25000'))
  pass('2034 fixture response and browser total unchanged across opt-in. Chromium shows approved 120000 less outstanding 25000 = low 95000, below reserve 100000')

  stage = 'invalid range, Host, identity, disabled import and runtime role drift'
  for (const query of [
    'end=2035-01-05', 'statement=2034-12-31', 'statement=&end=2035-01-05',
    'statement=2034-12-31&end=2034-12-31', 'statement=2034-12-31&end=2034-12-30',
    'statement=2034-12-31&end=2035-02-30', 'statement=2034-12-31&end=2035-01-05&end=2035-01-06',
    'statement=2034-12-31&statement=2034-12-31&end=2035-01-05',
    'statement=2034-12-31&end=2035-01-05&account=fictional-other',
    'statement=2034-12-30&end=2035-01-05', 'statement=2033-12-30&end=2034-01-02',
    'statement=2034-12-31&end=2036-01-01', 'statement=2033-12-31&end=2035-01-05',
  ]) await expectError('/register-state?' + query, 400, refused)
  for (const path of [approvedCloses, ranged('2035-01-05')]) {
    await expectError(path, 403, null, {authenticated: false})
    await expectError(path, 403, null, {headers: {[header]: assertion('synthetic:other')}})
    await expectError(path, 403, null, {headers: {Host: 'wrong.fixture.invalid', 'X-Forwarded-Host': new URL(origin).host}})
  }
  await expectError('/statement-import', 404, {error: 'Not found.'})
  for (const path of ['/statement-import/preview', '/statement-import/confirm']) {
    await expectError(path, 404, {error: 'Not found.'}, {...write, method: 'POST'})
  }
  for (const [disable, restore] of [
    [`REVOKE EXECUTE ON FUNCTION ${capability} FROM ${forecaster};`,
      `GRANT EXECUTE ON FUNCTION ${capability} TO ${forecaster};`],
    [`ALTER ROLE ${forecaster} IN DATABASE ${database} SET log_duration = on;`,
      `ALTER ROLE ${forecaster} IN DATABASE ${database} SET log_duration = off;`],
  ]) {
    admin(disable)
    await expectError(approvedCloses, 503, unavailable)
    await expectError(ranged('2035-01-05'), 503, unavailable)
    assert.equal((await call('/register-state')).body, fixed.body)
    activityClosed()
    admin(restore)
  }
  assert.equal(dataSnapshot(), beforeRange)
  pass('Invalid, unapproved, duplicate, oversized and cross-account requests refused. Wrong identity/Host and missing grant or unsafe role settings refused. Import disabled, no writes or leaked sessions')

  stage = 'matched posting and January close through Chromium'
  admin(`
    INSERT INTO workbook_entries (workbook, sheet, source_row, account, effective, description, delta)
      VALUES ('${privateSource}','posted',3,'fictional-checking','2035-01-08','${privatePosting}',-25000);
    SELECT record_check_observation('fictional-checking','${privateSource}','posted',3);
    SELECT confirm_check_match('fictional-checking','${privateSource}','posted',3,'mailed-check');
    SELECT approve_statement_close('fictional-checking','2035-01-01','2035-01-31','fixture','jan',95000);
  `)
  const afterMatch = dataSnapshot()
  await rangePage.reload()
  await rangePage.waitForFunction(() => document.querySelector('#forecast').textContent === 'Ending $1,200.00 · Low $1,200.00 · On target')
  await applyRange('2034-12-31', '2035-01-09', low)
  assert.deepEqual(await rangePage.locator('#entries tr').allTextContents(), [
    '2035-01-08—mailed-check (Matched and posted)-$250.00$950.00Read only',
  ])
  const matched = await call(ranged('2035-01-09'))
  assert.equal(matched.status, 200)
  assert.deepEqual(JSON.parse(matched.body), rangeState('2035-01-08', 'posted', '-25000'))
  await applyRange('2035-01-31', '2035-02-05', low)
  assert.equal(await rangePage.locator('#entries tr').count(), 0)
  const included = await call(ranged('2035-02-05', '2035-01-31'))
  assert.equal(included.status, 200)
  assert.deepEqual(JSON.parse(included.body), rangeState(null, 'posted-in-close', null, '2035-01-31', '95000'))
  await rangePage.reload()
  await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, low)
  assert.equal(await summary.textContent(), low)
  assert.equal(dataSnapshot(), afterMatch)
  activityClosed()
  pass('Jan 8 match replaces the Jan 5 estimate exactly once. Jan 31 approved 95000 stays 95000 in February after reload. Table rows and xmin unchanged, all sessions closed')

  stage = 'raw response, artifact and log canaries'
  const privateBytes = [privatePosting, privateSource, otherMemo, 'unrelated-credit']
  assert.ok(privateBytes.every(value => ![outstanding, matched, included].some(response => response.body.includes(value))))
  const forbiddenBytes = [readPassword, editPassword, forecastPassword, adminPassword, identity, owner, secretMemo, ...privateBytes]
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
  pass('Raw posting, source and unrelated-account values absent from ranged responses, canaries absent from Node/PostgreSQL logs and the artifact')
} catch (error) {
  process.stderr.write('FAIL ' + stage + ' (' + (error.code ?? error.name) + ')\n')
  process.exitCode = 1
} finally {
  await browser?.close()
  await stop()
  if (container) docker(['rm', '-f', '-v', container])
  rmSync(dir, {recursive: true, force: true})
}
