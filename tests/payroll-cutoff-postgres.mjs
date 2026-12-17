import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { projectPayroll } from '../src/payroll.mjs'
import { reconcilePayrollIdentity } from '../src/payroll-identity.ts'
import forecast from '../web/forecast-read.js'

let stage = 'initialization'
const db = sql => {
  const run = spawnSync('docker', ['exec', '-i', process.env.POSTGRES_CONTAINER,
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'ledger_smoke'],
    { input: sql, encoding: 'utf8' })
  if (run.status !== 0) throw new Error('database command failed')
  return run.stdout.trim()
}

try {
  stage = 'migrations and fictional native setup'
  for (const path of ['001.sql', '002-scheduled-entries.sql', '004-statement-close.sql'])
    db(readFileSync(new URL('../db/' + path, import.meta.url), 'utf8'))
  db(`
    INSERT INTO accounts VALUES ('cedar-current','USD'),('cedar-reserve','USD'),('other-current','USD');
    INSERT INTO checkpoints VALUES ('cedar-current','2040-12-13',10000,false),
      ('cedar-reserve','2040-12-13',20000,false),('other-current','2040-12-13',30000,false);
    INSERT INTO workbook_entries VALUES
      ('fictional-stub','posted',2,'cedar-current','2040-12-14','Checking net',434),
      ('fictional-stub','posted',3,'cedar-reserve','2040-12-14','Reserve net',217),
      ('fictional-stub','posted',4,'cedar-current','2040-12-14','Independent expense',-53),
      ('other-stub','posted',2,'other-current','2040-12-14','Unrelated same-day credit',434);
    SELECT create_scheduled_entry('cedar-current','scheduled-88','2040-12-21',1,'Checking plan',517);
    SELECT create_scheduled_entry('cedar-reserve','scheduled-89','2040-12-21',1,'Reserve plan',259);
    SELECT create_scheduled_entry('other-current','scheduled-88','2040-12-21',1,'Unrelated same-day plan',517);
  `)
  const approve = `SELECT approve_statement_close('cedar-current','2040-12-14','2040-12-14',
    'fictional-statement','close-cedar',10381);`
  assert.equal(db(approve), 'accepted')
  assert.equal(db(`SELECT approve_statement_close('other-current','2040-12-14','2040-12-14',
    'fictional-statement','close-other',30434);`), 'accepted')

  // Explicit fictional source manifest, independent of the pay declarations below.
  // The fixture supplies payroll/role metadata and exact source identities only.
  // Account, currency, day and cents are always read from native records.
  const snapshot = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
    WITH manifest(kind, key, lookup_account, event, portion, role) AS (VALUES
      ('posted',jsonb_build_array('fictional-stub','posted',2)::text,'cedar-current','past-pay','past-c','checking'),
      ('posted',jsonb_build_array('fictional-stub','posted',3)::text,'cedar-reserve','past-pay','past-r','reserve'),
      ('plan','scheduled-88','cedar-current','next-pay','next-c','checking'),
      ('plan','scheduled-89','cedar-reserve','next-pay','next-r','reserve')),
    movements AS (
      SELECT 'posted' AS kind,id,account,effective,delta FROM postings
      UNION ALL
      SELECT 'plan',e.id,e.account,e.effective,e.delta FROM accounts a
        CROSS JOIN LATERAL read_scheduled_entries(a.id) e
    ), canonical AS (
      SELECT m.kind,m.key,m.event AS "payEventId",m.portion AS "portionId",m.role,
        v.account AS "accountId",a.currency,v.effective AS date,v.delta::text AS cents
      FROM manifest m JOIN movements v ON (v.kind,v.id,v.account)=(m.kind,m.key,m.lookup_account)
        JOIN accounts a ON a.id=v.account
    ), approved AS (
      SELECT a.id AS account,a.currency,c.*,jsonb_build_array(a.id,c.source,c.source_object,c.period_end)::text AS id
      FROM accounts a CROSS JOIN LATERAL read_statement_closes(a.id) c
      WHERE NOT c.needs_review
    ), selected AS (SELECT * FROM approved WHERE account='cedar-current')
    SELECT jsonb_build_object(
      'close',(SELECT to_jsonb(s)||jsonb_build_object('approved_balance',s.approved_balance::text) FROM selected s),
      'other',(SELECT to_jsonb(s) FROM approved s WHERE s.account='other-current'),
      'canonical',(SELECT jsonb_agg(c ORDER BY c.kind,c.key) FROM canonical c),
      'membership',(SELECT jsonb_agg(jsonb_build_object('checkpointId',s.id,'accountId',p.account,
        'currency',s.currency,'periodStart',s.period_start,'cutoff',s.period_end,'postedKey',p.id,
        'payEventId',c."payEventId",'portionId',c."portionId",'date',p.effective,'cents',p.delta::text))
        FROM selected s JOIN postings p ON p.account=s.account AND p.effective BETWEEN s.period_start AND s.period_end
        JOIN canonical c ON c.kind='posted' AND c.key=p.id AND c."accountId"=p.account),
      'state',jsonb_build_array(
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.account,p.id) FROM postings p),
        (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.account,e.id) FROM scheduled_entries e),
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.account,c.through_day) FROM checkpoints c),
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.account,s.period_end) FROM statement_close_provenance s))
    );
    COMMIT;`
  stage = 'approved snapshot and exact split'
  const before = db(snapshot)
  const {close,other,canonical,membership} = JSON.parse(before)
  const cents = rows => rows.map(row => ({...row,cents:BigInt(row.cents)}))
  assert.equal(close.approved_balance, '10381')
  assert.equal(close.period_start, '2040-12-14')
  assert.equal(close.period_end, '2040-12-14')
  assert.equal(canonical.length, 4)
  assert.equal(membership.length, 1)
  assert.equal(membership[0].cents, '434')
  const scope = {checkpointId:close.id,checkingAccountId:close.account,
    reserveAccountId:'cedar-reserve',currency:close.currency,periodStart:close.period_start,
    cutoff:close.period_end,through:'2040-12-21'}
  const dates = ['2040-12-14','2040-12-21']
  const checks = projectPayroll(dates.map(date => ({date,grossCents:1003,deductionCents:51,
    withholdingCents:101,requestedContributionCents:200})),275,[2,1])
  assert.deepEqual(checks.map(c=>[c.grossCents,c.netCents,c.deposits]),
    [[1003,651,[434,217]],[1003,776,[517,259]]])
  const events = [
    {payEventId:'past-pay',date:dates[0],portions:[
      {portionId:'past-c',role:'checking',accountId:'cedar-current',link:{kind:'posted',key:'["fictional-stub", "posted", 2]'}},
      {portionId:'past-r',role:'reserve',accountId:'cedar-reserve',link:{kind:'posted',key:'["fictional-stub", "posted", 3]'}}]},
    {payEventId:'next-pay',date:dates[1],portions:[
      {portionId:'next-c',role:'checking',accountId:'cedar-current',link:{kind:'plan',key:'scheduled-88'}},
      {portionId:'next-r',role:'reserve',accountId:'cedar-reserve',link:{kind:'plan',key:'scheduled-89'}}]}
  ]
  const input = {scope,checks,events,canonical:cents(canonical),bookedChecking:cents(membership)}
  const result = reconcilePayrollIdentity(input)
  assert.equal(result.status,'verified')
  assert.deepEqual(result.linked.map(r=>r.cents), [434n,217n,517n,259n])
  assert.deepEqual(result.futureChecking.map(r=>[r.key,r.cents]), [['scheduled-88',517n]])
  stage = 'shared future forecast'
  const projected = forecast.readForecast({
    opening: Number(close.approved_balance),
    entries:result.futureChecking.map(r=>({date:r.date,amount:Number(r.cents)})),
    through:scope.through,reserve:0
  })
  assert.deepEqual(projected.rows, [{date:'2040-12-21',amount:517,balance:10898}])
  stage = 'explicit refusals and unchanged replay'
  const refuse = change => {
    const variant = structuredClone(input)
    change(variant)
    assert.deepEqual(reconcilePayrollIdentity(variant), {status:'unverified'})
  }
  refuse(v=>{v.scope.checkpointId=other.id;v.scope.checkingAccountId=other.account})
  refuse(v=>{v.events[0].portions[0].link.key='["other-stub", "posted", 2]'})
  const wrongManifest = JSON.parse(db(snapshot.replaceAll("jsonb_build_array('fictional-stub','posted',2)::text,'cedar-current'",
    "jsonb_build_array('other-stub','posted',2)::text,'other-current'")))
  assert.equal(wrongManifest.membership,null)
  refuse(v=>{v.canonical=cents(wrongManifest.canonical);v.bookedChecking=[]})
  assert.deepEqual(reconcilePayrollIdentity(input),result)
  assert.equal(db(approve),'replayed')
  assert.equal(db(snapshot),before)
  console.log('Fictional PostgreSQL approved checking 10381 cents; one planned checking credit 517 cents; ending 10898 cents; lookalike and alternate scope refused; state and replay unchanged.')
} catch {
  console.error('Fictional payroll verification failed at: ' + stage)
  process.exitCode = 1
}
