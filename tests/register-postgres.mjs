import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {lookup} from 'node:dns/promises'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import pg from 'pg'
import {createRegisterPostgres} from '../src/server/register-postgres.mjs'

const image = 'postgres:18.7-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0'
const database = 'easywind_synthetic'
const runtime = 'easywind_candidate_tls'
const privileged = 'easywind_candidate_wrong'
const password = randomBytes(24).toString('hex')
const wrongRolePassword = randomBytes(24).toString('hex')
const wrongPassword = randomBytes(24).toString('hex')
const adminPassword = randomBytes(24).toString('hex')
const savedToken = randomBytes(8).toString('hex')
const rejectedToken = randomBytes(8).toString('hex')
const canary = "Fictional owner's memo " + savedToken
const rejectedMemo = 'Fictional rejected memo ' + rejectedToken
const protectedText = [password, wrongRolePassword, wrongPassword, adminPassword, savedToken,
  rejectedToken, 'Other account only']
const unavailable = {message: 'Register database unavailable.'}
const invalid = {message: 'Invalid register database request.'}
const temp = mkdtempSync(join(tmpdir(), 'register-postgres-'))
let container, bouncer, bouncerStopped
let bouncerLog = ''
let stage = 'create disposable TLS certificates'
let appOutput = ''
let succeeded = false
const print = process.stdout.write.bind(process.stdout)
const stderr = process.stderr.write.bind(process.stderr)

// Scan the adapter's public errors and all Node output. Print only fixed test
// outcomes, including on fixture setup failures.
process.stdout.write = chunk => { appOutput += String(chunk); return true }
process.stderr.write = chunk => { appOutput += String(chunk); return true }

function command(program, args, input) {
  const result = spawnSync(program, args, {
    input, encoding: 'utf8', timeout: 240_000, stdio: ['pipe', 'pipe', 'pipe']
  })
  if (result.status !== 0) throw new Error(`${program} failed`)
  return result.stdout.trim()
}

const docker = (args, input) => command('docker', args, input)
const admin = sql => docker(['exec', '-i', container, 'psql', '-XAtq',
  '-v', 'ON_ERROR_STOP=1', '-U', 'fixture_admin', '-d', database], sql)
const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const cert = name => readFileSync(join(temp, name), 'utf8')
const outputSafe = output => protectedText.every(value => !output.includes(value))
const pass = message => print('PASS ' + message + '\n')

function materialize(name, text) {
  const file = join(temp, name)
  writeFileSync(file, text, {mode: 0o600})
  return file
}

function configureLogging(role) {
  return [
    'log_statement = none', 'log_duration = off', 'log_min_duration_statement = -1',
    'log_min_duration_sample = -1', 'log_transaction_sample_rate = 0',
    'log_parameter_max_length = 0', 'log_parameter_max_length_on_error = 0',
    'log_error_verbosity = terse', 'log_min_messages = error', 'log_min_error_statement = panic'
  ].map(setting => `ALTER ROLE ${role} IN DATABASE ${database} SET ${setting};`).join('\n')
}

async function waitUntil(check) {
  for (let count = 0; count < 60; count++) {
    try {
      if (check()) return
    } catch {}
    await delay(250)
  }
  throw new Error('fixture did not become ready')
}

const pooledAdapters = new Set()
function adapter(env, overrides = {}) {
  const db = createRegisterPostgres({...env, ...overrides})
  pooledAdapters.add(db)
  return db
}

function connection(env) {
  // A separate restricted login lets the test observe server permissions and
  // verified TLS directly. All application operations call the exported adapter.
  return new pg.Client({
    host: env.SCHEDULE_POSTGRES_HOST, port: Number(env.SCHEDULE_POSTGRES_PORT),
    database, user: runtime, password, connectionTimeoutMillis: 3000,
    ssl: {ca: env.SCHEDULE_POSTGRES_CA, rejectUnauthorized: true}
  })
}

async function rejectsSafely(operation, expected = unavailable) {
  await assert.rejects(operation, error =>
    error.message === expected.message && !('cause' in error) &&
    outputSafe(JSON.stringify(error)) && outputSafe(error.stack))
}

async function exercise(env, label) {
  stage = label + ' backend TLS, version and role restrictions'
  const direct = connection(env)
  try {
    await direct.connect()
    const {rows: [facts]} = await direct.query(`SELECT version(), current_user,
      (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls,
      (SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS protocol`)
    assert.equal(facts.current_user, runtime)
    assert.match(facts.version, /^PostgreSQL 18\.7\b/)
    assert.equal(facts.tls, true)
    assert.match(facts.protocol, /^TLSv1\.[23]$/)
    const privileges = await direct.query(`SELECT
      has_table_privilege(current_user, 'public.workbook_entries', 'SELECT') AS raw,
      has_table_privilege(current_user, 'public.scheduled_entries', 'INSERT,DELETE') AS write,
      has_function_privilege(current_user, 'public.create_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE') AS create,
      EXISTS (SELECT FROM public.read_scheduled_entries($1)) AS other`, ['fictional-other'])
    assert.deepEqual(privileges.rows[0], {raw: false, write: false, create: false, other: false})
    await assert.rejects(direct.query('SELECT * FROM public.workbook_entries'), {code: '42501'})
    await assert.rejects(direct.query('SET ROLE fixture_admin'), {code: '42501'})
  } finally {
    await direct.end()
  }
  stage = label + ' adapter entry point and exact cents'
  const db = adapter(env)
  const results = await Promise.all([db.readRegister('2034-01-15'), db.readRegister(), db.readRegister('2034-06-30')])
  assert.deepEqual(results[0].closes, [{date: '2034-01-15', balance: '-9007199254741001'},
    {date: '2034-06-30', balance: '100000'}])
  assert.deepEqual(results[0].entries.map(({id}) => id), ['exact', 'edit-me', 'mailed'])
  assert.equal(results[0].entries[0].delta, '9007199254740993')
  assert.equal(results[0].entries[0].position, '9007199254740994')
  assert.equal(results[2].checks[0].delta, '-12500')
  assert.equal(results[2].checks[0].id, 'mailed')
  assert.deepEqual(results[1].checks, [])
  assert.ok(!JSON.stringify(results).includes('other-only'))

  stage = label + ' adapter scoped edits and rollback'
  const edit = {id: 'edit-me', date: '2034-02-09', position: '13', description: canary, delta: '-201'}
  await db.editScheduledEntry(edit)
  assert.deepEqual((await db.readRegister()).entries.find(({id}) => id === edit.id), edit)
  await rejectsSafely(() => db.editScheduledEntry({...edit, id: 'other-only'}))
  await rejectsSafely(() => db.editScheduledEntry({...edit, id: 'old'}))
  await rejectsSafely(() => db.editScheduledEntry({...edit, date: '2035-01-01'}), invalid)
  await rejectsSafely(() => db.editScheduledEntry({...edit, delta: 201}), invalid)
  await rejectsSafely(() => db.editScheduledEntry({...edit, account: 'fictional-other'}), invalid)
  await rejectsSafely(() => db.readRegister('2035-01-01'), invalid)
  await rejectsSafely(() => db.editScheduledEntry({...edit, description: rejectedMemo, delta: '-202'}))
  assert.deepEqual((await db.readRegister()).entries.find(({id}) => id === edit.id), edit)
  await db.close()
  await rejectsSafely(() => db.readRegister())
  pass(label + ' verified TLS, PostgreSQL 18.7, restricted scope, exact cents, bound edit and error recovery')
}

async function startPooler(port) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const listenPort = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const userList = materialize('pooler-users', `"${runtime}" "${password}"\n`)
  const config = materialize('pooler.ini', `
[databases]
${database} = host=127.0.0.1 port=${port} dbname=${database}
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = ${listenPort}
unix_socket_dir =
auth_type = scram-sha-256
auth_file = ${userList}
pool_mode = transaction
default_pool_size = 1
max_prepared_statements = 0
client_tls_sslmode = require
client_tls_cert_file = ${join(temp, 'server.crt')}
client_tls_key_file = ${join(temp, 'server.key')}
server_tls_sslmode = verify-full
server_tls_ca_file = ${join(temp, 'server.crt')}
`)
  bouncer = spawn(process.env.REGISTER_TEST_PGBOUNCER, [config], {stdio: ['ignore', 'ignore', 'pipe']})
  bouncer.stderr.on('data', data => { bouncerLog += data })
  bouncer.on('error', () => {})
  bouncerStopped = new Promise(resolve => bouncer.on('close', resolve))
  await waitUntil(() => bouncerLog.includes('process up:'))
  return String(listenPort)
}

try {
  if (process.env.REGISTER_TEST_REQUIRE_PGBOUNCER === '1' && !process.env.REGISTER_TEST_PGBOUNCER) {
    stage = 'PgBouncer required but REGISTER_TEST_PGBOUNCER is unset'
    throw new Error('missing PgBouncer executable')
  }
  command('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', join(temp, 'server.key'), '-out', join(temp, 'server.crt')])
  command('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=untrusted-fixture',
    '-keyout', join(temp, 'wrong.key'), '-out', join(temp, 'wrong.crt')])

  stage = 'start and seed PostgreSQL'
  container = docker(['run', '--detach', '--publish', '127.0.0.1::5432',
    '-e', 'POSTGRES_USER=fixture_admin', '-e', 'POSTGRES_DB=' + database,
    '-e', 'POSTGRES_PASSWORD=' + adminPassword, image])
  const port = docker(['port', container, '5432/tcp']).split(':').at(-1)
  await waitUntil(() => admin("SELECT NOT pg_is_in_recovery() AND current_setting('listen_addresses') = '*';") === 't')
  docker(['exec', '-i', '-u', 'postgres', container, 'sh', '-c',
    'umask 077; cat > "$PGDATA/server.key"'], cert('server.key'))
  docker(['exec', '-i', '-u', 'postgres', container, 'sh', '-c',
    'umask 077; cat > "$PGDATA/server.crt"'], cert('server.crt'))
  docker(['exec', '-i', '-u', 'postgres', container, 'sh', '-c', 'cat > "$PGDATA/pg_hba.conf"'], `
local all fixture_admin trust
hostssl ${database} ${runtime},${privileged} all scram-sha-256
host all all all reject
`)
  admin(`ALTER SYSTEM SET ssl = 'on'; SELECT pg_reload_conf();`)
  await waitUntil(() => admin('SHOW ssl;') === 'on')

  for (const file of ['db/001.sql', 'db/002-scheduled-entries.sql',
    'db/003-scheduled-create-receipts.sql', 'db/004-statement-close.sql', 'db/005-check-cutoff.sql',
    'local-register/fixtures.sql']) admin(source(file))
  admin(`
    SELECT public.create_scheduled_entry('fictional-checking','exact','2034-01-18',9007199254740994,
      'Exact fictional entry',9007199254740993);
    SELECT public.create_scheduled_entry('fictional-checking','edit-me','2034-02-08',2,'Fictional edit',-101);
    SELECT public.create_scheduled_entry('fictional-checking','old','2033-12-31',1,'Outside the horizon',-50);
    INSERT INTO checkpoints (account, through_day, balance) VALUES ('fictional-checking','2034-05-31',100000);
    SELECT public.approve_statement_close('fictional-checking','2034-06-01','2034-06-30','fixture','june',100000);
    SELECT public.create_scheduled_entry('fictional-checking','mailed','2034-06-29',1,'Fictional check',-12500);
    SELECT public.record_check_intent('fictional-checking','mailed','2034-07-03');
    CREATE ROLE ${runtime} LOGIN NOINHERIT PASSWORD '${password}';
    CREATE ROLE ${privileged} LOGIN CREATEDB NOINHERIT PASSWORD '${wrongRolePassword}';
    CREATE FUNCTION public.fixture_reject_memo() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.description = '${rejectedMemo}' THEN RAISE EXCEPTION 'Fictional memo rejected'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fixture_reject_memo AFTER UPDATE ON public.scheduled_entries
      FOR EACH ROW EXECUTE FUNCTION public.fixture_reject_memo();
  `)
  admin(source('tests/restricted-pg18-role.sql').replace(/\bpostgres\b/g, runtime))
  admin(`GRANT CONNECT ON DATABASE ${database} TO ${privileged};
    ${configureLogging(runtime)}
    ${configureLogging(privileged)}`)

  const env = {
    SCHEDULE_POSTGRES_HOST: 'localhost', SCHEDULE_POSTGRES_PORT: port,
    SCHEDULE_POSTGRES_DATABASE: database, SCHEDULE_POSTGRES_USER: runtime,
    SCHEDULE_POSTGRES_PASSWORD: password, SCHEDULE_POSTGRES_CA: cert('server.crt')
  }
  await exercise(env, 'Direct')

  stage = 'bad certificate, hostname, password and role'
  assert.equal((await lookup('127.1')).address, '127.0.0.1')
  for (const overrides of [
    {SCHEDULE_POSTGRES_CA: undefined}, {SCHEDULE_POSTGRES_CA: cert('wrong.crt')},
    // Linux resolves the shortened loopback address to the same listener.
    {SCHEDULE_POSTGRES_HOST: '127.1'}, {SCHEDULE_POSTGRES_PASSWORD: wrongPassword},
    {SCHEDULE_POSTGRES_USER: privileged, SCHEDULE_POSTGRES_PASSWORD: wrongRolePassword}
  ]) {
    const rejected = adapter(env, overrides)
    await rejectsSafely(() => rejected.readRegister())
    await rejected.close()
  }
  assert.throws(() => adapter(env, {SCHEDULE_POSTGRES_USER: 'fixture_admin'}), unavailable)
  pass('wrong hostname, CA, password and privileged runtime rejected with fixed errors')

  stage = 'lock timeout and independent edit recovery'
  const locker = connection(env)
  const db = adapter(env)
  try {
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('SELECT 1 FROM public.scheduled_entries WHERE id = $1 FOR UPDATE', ['edit-me'])
    const edit = {id: 'edit-me', date: '2034-02-09', position: '13', description: canary, delta: '-203'}
    const start = performance.now()
    await rejectsSafely(() => db.editScheduledEntry(edit))
    const took = performance.now() - start
    assert.ok(took >= 900 && took < 4000)
    await locker.query('ROLLBACK')
    assert.equal((await db.readRegister()).entries.find(({id}) => id === 'edit-me').delta, '-201')
    await db.editScheduledEntry(edit)
    assert.equal((await db.readRegister()).entries.find(({id}) => id === 'edit-me').delta, '-203')
  } finally {
    await locker.end()
    await db.close()
  }
  pass('locked edit timed out; failed connection was discarded and next edit committed')

  if (process.env.REGISTER_TEST_PGBOUNCER) {
    stage = 'start transaction-mode PgBouncer'
    const poolPort = await startPooler(port)
    const pooled = {...env, SCHEDULE_POSTGRES_PORT: poolPort}
    await exercise(pooled, 'PgBouncer transaction mode')
    stage = 'prove backend reuse by separate PgBouncer clients'
    const pids = []
    for (let i = 0; i < 2; i++) {
      const client = connection(pooled)
      try {
        await client.connect()
        await client.query('BEGIN')
        const {rows: [row]} = await client.query(`SELECT pg_backend_pid() AS pid,
          current_setting('transaction_timeout') AS timeout,
          current_setting('lock_timeout') AS lock`)
        pids.push(row.pid)
        assert.equal(row.timeout, '0')
        assert.equal(row.lock, '0')
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
    }
    assert.equal(pids[0], pids[1])
    pass('both PgBouncer clients reused one backend with clean transaction-local settings')
  } else {
    print('SKIP PgBouncer (REGISTER_TEST_PGBOUNCER unset)\n')
  }

  stage = 'wrong logging defaults fail closed'
  admin(`ALTER ROLE ${runtime} IN DATABASE ${database} SET log_min_error_statement = error;`)
  const drifted = adapter(env)
  await rejectsSafely(() => drifted.readRegister())
  await drifted.close()
  pass('backend logging drift blocked before register data access')

  stage = 'server with TLS disabled'
  admin("ALTER SYSTEM SET ssl = 'off'; SELECT pg_reload_conf();")
  await waitUntil(() => admin('SHOW ssl;') === 'off')
  const plaintext = adapter(env)
  await rejectsSafely(() => plaintext.readRegister())
  await plaintext.close()
  pass('server without TLS refused by the adapter')

  stage = 'validate database state and scan logs for fictional canaries'
  assert.equal(admin("SELECT delta FROM public.scheduled_entries WHERE id = 'other-only';"), '-999999')
  assert.equal(admin("SELECT delta FROM public.scheduled_entries WHERE id = 'old';"), '-50')
  // Docker writes PostgreSQL stderr to its stderr stream.
  const pgLogResult = spawnSync('docker', ['logs', container], {encoding: 'utf8'})
  assert.equal(pgLogResult.status, 0)
  const pgLog = pgLogResult.stdout + pgLogResult.stderr
  assert.ok(pgLog.includes('Fictional memo rejected'))
  assert.ok(pgLog.includes('canceling statement due to lock timeout'))
  assert.ok(outputSafe(pgLog + bouncerLog + appOutput))
  pass('PostgreSQL, PgBouncer when enabled, and Node output contained no request or password canaries')
  succeeded = true
} catch {
  stderr('FAIL ' + stage + '\n')
} finally {
  try {
    await Promise.all([...pooledAdapters].map(db => db.close()))
    if (bouncer) {
      bouncer.kill('SIGINT')
      await bouncerStopped
    }
    if (container) docker(['rm', '--force', '--volumes', container])
  } finally {
    rmSync(temp, {recursive: true, force: true})
  }
  process.exitCode = succeeded ? 0 : 1
}
