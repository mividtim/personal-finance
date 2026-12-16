import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';

const ledger = { module: { exports: undefined } };
runInNewContext(readFileSync(new URL('../web/ledger.js', import.meta.url), 'utf8'), ledger);
const project = ledger.module.exports;
const source = process.env.REHEARSAL_SOURCE;
const target = process.env.REHEARSAL_TARGET;
const sourceDb = 'rehearsal_source';
const targetDb = 'rehearsal_target';
let stage = 'GitHub-hosted fixtures only';
let temp;

function requireTrue(condition) {
  if (!condition) throw new Error('rehearsal assertion failed');
}

function invoke(program, args, input, stdout = 'pipe') {
  const result = spawnSync(program, args, { input, encoding: 'utf8',
    stdio: ['pipe', stdout, 'ignore'] });
  requireTrue(result.status === 0);
  return result.stdout?.trim();
}

function run(container, ...args) {
  return invoke('docker', ['exec', '-i', container, ...args]);
}

function sql(container, database, input) {
  return invoke('docker', ['exec', '-i', container, 'psql', '-XAtq',
    '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database], input);
}

function identity(container, database, role) {
  requireTrue(run(container, 'printenv', 'REHEARSAL_ROLE') === role);
  requireTrue(run(container, 'printenv', 'POSTGRES_DB') === database);
  const [name, system, version] = sql(container, database, `
    SELECT current_database(), system_identifier::text, current_setting('server_version_num')
    FROM pg_control_system();`).split('|');
  requireTrue(name === database && /^\d+$/.test(system) && version === '160010');
  return system;
}

function schema(container, database) {
  // A fixed alphanumeric key makes schema-only output reproducible without
  // removing SQL lines, comments, ownership, ACLs, or any object definitions.
  return run(container, 'pg_dump', '-U', 'postgres', '-d', database,
    '--schema-only', '--restrict-key=FictionalRehearsalSchema');
}

function eligibleTarget(container, database, sourceSystem, pristineSchema) {
  if (container !== target || container === source || database !== targetDb) return false;
  if (identity(container, database, 'target') === sourceSystem) return false;
  return sql(container, database, `
    SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
        ('pg_catalog', 'information_schema', 'pg_toast', 'public'));`) === 't' &&
    schema(container, database) === pristineSchema;
}

function restoreArchive(container, database, sourceSystem, pristineSchema, archive) {
  if (!eligibleTarget(container, database, sourceSystem, pristineSchema)) return false;
  const input = openSync(archive, 'r');
  try {
    const restore = spawnSync('docker', ['exec', '-i', container, 'pg_restore', '-U', 'postgres',
      '-d', database, '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error'],
    { stdio: [input, 'ignore', 'ignore'] });
    requireTrue(restore.status === 0);
  } finally {
    closeSync(input);
  }
  return true;
}

function snapshot(container, database) {
  return JSON.parse(sql(container, database, `
    SELECT json_build_object(
      'counts', ARRAY[(SELECT count(*) FROM accounts), (SELECT count(*) FROM checkpoints),
        (SELECT count(*) FROM statement_close_provenance), (SELECT count(*) FROM scheduled_entries),
        (SELECT count(*) FROM workbook_entries), (SELECT count(*) FROM transfers),
        (SELECT count(*) FROM scheduled_create_receipts)],
      'receipt', (SELECT original FROM scheduled_create_receipts
        WHERE account='rehearsal-checking' AND id='c'),
      'close', (SELECT json_build_array(period_start,period_end,source,source_object,
        version,approved_balance::text,needs_review) FROM read_statement_closes('rehearsal-checking')),
      'checkpoint', (SELECT json_build_array(balance::text,needs_review) FROM checkpoints
        WHERE account='rehearsal-checking' AND through_day='2034-03-31'),
      'schedule', (SELECT json_agg(json_build_array(id,effective,position::text,description,delta::text)
        ORDER BY ordinal) FROM read_scheduled_entries('rehearsal-checking') WITH ORDINALITY
        AS r(account,id,effective,position,description,delta,ordinal)),
      'otherSchedule', (SELECT json_agg(json_build_array(id,effective,position::text,description,delta::text))
        FROM read_scheduled_entries('rehearsal-other'))
    );`));
}

function forecast(state) {
  requireTrue(state.close[6] === false && state.checkpoint[1] === false &&
    state.checkpoint[0] === state.close[5]);
  const cents = (value) => {
    const result = Number(value);
    requireTrue(Number.isSafeInteger(result) && String(result) === value);
    return result;
  };
  return JSON.parse(JSON.stringify(project(cents(state.close[5]), state.schedule
    .filter(([, date]) => date > state.close[1])
    .map(([id, date, , description, delta]) => ({ id, date, description, amount: cents(delta) })),
  '2034-04-15', 15000)));
}

try {
  requireTrue(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
  requireTrue(process.argv.length === 2 && /^[a-f0-9]{64}$/.test(source ?? '') &&
    /^[a-f0-9]{64}$/.test(target ?? '') && source !== target);
  stage = 'source and target preflight';
  const sourceSystem = identity(source, sourceDb, 'source');
  // Read the pristine template from the separate, pinned source cluster.
  const pristineSchema = schema(source, 'template1');
  requireTrue(pristineSchema.length > 0 && schema(source, sourceDb) === pristineSchema);
  requireTrue(!eligibleTarget(source, targetDb, sourceSystem, pristineSchema));
  requireTrue(!eligibleTarget(target, sourceDb, sourceSystem, pristineSchema));
  requireTrue(!eligibleTarget(target, 'postgres', sourceSystem, pristineSchema));
  requireTrue(!eligibleTarget(target, targetDb, identity(target, targetDb, 'target'), pristineSchema));
  requireTrue(eligibleTarget(target, targetDb, sourceSystem, pristineSchema));
  requireTrue(sql(source, sourceDb,
    "SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace);") === 't');
  console.log('PASS: separate PostgreSQL 16.10 clusters; source and non-fixture targets rejected.');

  stage = 'source migrations and fictional seed';
  for (const file of ['db/001.sql', 'db/002-scheduled-entries.sql',
    'db/003-scheduled-create-receipts.sql', 'db/004-statement-close.sql']) {
    sql(source, sourceDb, readFileSync(file, 'utf8'));
  }
  requireTrue(sql(source, sourceDb, `
    INSERT INTO accounts VALUES ('rehearsal-checking', 'USD'), ('rehearsal-other', 'USD');
    INSERT INTO workbook_entries VALUES
      ('invented', 'checking', 2, 'rehearsal-checking', '2034-03-09', 'Fixture credit', 251);
    INSERT INTO checkpoints VALUES ('rehearsal-checking', '2034-02-28', 20000, false);
    SELECT approve_statement_close('rehearsal-checking', '2034-03-01', '2034-03-31',
      'invented', 'march', 20251);`) === 'accepted');
  sql(source, sourceDb, `
    SELECT submit_scheduled_create('rehearsal-checking','c','2034-04-03',2,'Fixture credit',4500);
    SELECT edit_scheduled_entry('rehearsal-checking','c','2034-04-03',2,'Fixture credit',4000);
    SELECT create_scheduled_entry('rehearsal-checking','late','2034-04-20',0,'Outside horizon',-10000);
    SELECT create_scheduled_entry('rehearsal-checking','a','2034-04-03',2,'Fixture debit',-7201);
    SELECT create_scheduled_entry('rehearsal-checking','z','2034-04-03',1,'Fixture fee',-100);
    SELECT create_scheduled_entry('rehearsal-other','a','2034-04-01',0,'Other fixture',-1900);`);
  const before = snapshot(source, sourceDb);
  requireTrue(isDeepStrictEqual(before, {
    counts: [2, 2, 1, 5, 1, 0, 1],
    receipt: { id: 'c', date: '2034-04-03', position: '2', description: 'Fixture credit', delta: '4500' },
    close: ['2034-03-01','2034-03-31','invented','march',1,'20251',false],
    checkpoint: ['20251',false],
    schedule: [
      ['z','2034-04-03','1','Fixture fee','-100'],
      ['a','2034-04-03','2','Fixture debit','-7201'],
      ['c','2034-04-03','2','Fixture credit','4000'],
      ['late','2034-04-20','0','Outside horizon','-10000'],
    ],
    otherSchedule: [['a','2034-04-01','0','Other fixture','-1900']],
  }));
  const expected = forecast(before);
  requireTrue(isDeepStrictEqual(expected.rows.map(({ id, balance }) => [id, balance]),
    [['z',20151],['a',12950],['c',16950]]) &&
    expected.minimum === 12950 && expected.status === 'Below reserve' && expected.margin === -2050);

  stage = 'restricted archive';
  process.umask(0o077);
  temp = mkdtempSync(join(tmpdir(), 'fictional-pg-rehearsal-'));
  requireTrue((statSync(temp).mode & 0o777) === 0o700);
  const archive = join(temp, 'fixture.dump');
  const fd = openSync(archive, 'wx', 0o600);
  try {
    requireTrue((statSync(archive).mode & 0o777) === 0o600);
    invoke('docker', ['exec', source, 'pg_dump', '-U', 'postgres', '-d', sourceDb,
      '--format=custom', '--no-owner', '--no-acl'], undefined, fd);
  } finally {
    closeSync(fd);
  }
  requireTrue(statSync(archive).size > 0);

  stage = 'routine-only dirty target refusal';
  sql(target, targetDb, `CREATE FUNCTION public.rehearsal_guard_probe() RETURNS integer
    LANGUAGE sql IMMUTABLE AS 'SELECT 17';`);
  requireTrue(sql(target, targetDb,
    "SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace);") === 't');
  const dirtySchema = schema(target, targetDb);
  requireTrue(dirtySchema !== pristineSchema);
  requireTrue(!restoreArchive(target, targetDb, sourceSystem, pristineSchema, archive));
  requireTrue(schema(target, targetDb) === dirtySchema);
  requireTrue(sql(target, targetDb, 'SELECT public.rehearsal_guard_probe();') === '17');
  sql(target, targetDb, 'DROP FUNCTION public.rehearsal_guard_probe();');
  console.log('PASS: refused a target with only a custom routine before restore; target unchanged.');

  stage = 'isolated restore';
  requireTrue(restoreArchive(target, targetDb, sourceSystem, pristineSchema, archive));
  requireTrue(!restoreArchive(target, targetDb, sourceSystem, pristineSchema, archive));
  console.log('PASS: private archive restored; non-empty target refused.');

  stage = 'restored parity and unchanged source';
  const after = snapshot(target, targetDb);
  requireTrue(isDeepStrictEqual(before, after));
  requireTrue(isDeepStrictEqual(expected, forecast(after)));
  const replay = JSON.parse(sql(target, targetDb, `
    SELECT submit_scheduled_create('rehearsal-checking','c','2034-04-03',2,'Fixture credit',4500);`));
  requireTrue(isDeepStrictEqual(replay, { entry: after.receipt }));
  requireTrue(isDeepStrictEqual(after, snapshot(target, targetDb)));
  requireTrue(isDeepStrictEqual(before, snapshot(source, sourceDb)));
  console.log('PASS: row counts, approved checkpoint, schedule values/order, receipt replay and forecast match; source unchanged.');
} catch {
  console.error('Fictional restore rehearsal stopped at: ' + stage);
  process.exitCode = 1;
} finally {
  if (temp) rmSync(temp, { recursive: true, force: true });
}
