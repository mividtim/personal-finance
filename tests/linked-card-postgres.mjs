import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { projectCardsWithBookedPayment } from '../src/booked-card-payment.ts'
import { recordTransfer } from '../src/transfers.ts'

const container = 'per98-' + process.pid
const docker = (args, input) => execFileSync('docker', args, {
  input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
})
function sql(input) {
  try {
    return docker(['exec', '-i', container, 'psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1',
      '-v', 'VERBOSITY=verbose', '-U', 'postgres', '-d', 'synthetic'], input).trim()
  } catch (error) {
    throw Object.assign(new Error('Private PostgreSQL operation failed'), {
      code: /ERROR:\s+([0-9A-Z]{5}):/.exec(error.stderr)?.[1],
    })
  }
}

const db = {
  // Adapter used only for the repository's recordTransfer statement and
  // synthetic parameters. Quote as SQL strings with standard strings enabled.
  async query(statement, params) {
    sql("SET standard_conforming_strings = on;\n" +
      statement.replace(/\$(\d+)/g, (_, n) => "'" + params[Number(n) - 1].replaceAll("'", "''") + "'") + ';')
  },
}

async function verify() {
  docker(['run', '--rm', '-d', '--name', container, '--network', 'none',
    '-e', 'POSTGRES_PASSWORD=disposable-ci-only', '-e', 'POSTGRES_DB=synthetic',
    'postgres:16.10-bookworm', '-c', 'log_statement=none',
    '-c', 'log_min_error_statement=panic', '-c', 'log_min_messages=panic',
    '-c', 'log_error_verbosity=terse'])
  for (let attempt = 0; ; attempt++) {
    try {
      // TCP readiness distinguishes the final server from the init server.
      docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'synthetic'])
      break
    } catch {
      if (attempt >= 60) throw new Error('Readiness failed')
      await sleep(1000)
    }
  }
  assert.equal(sql('SHOW server_version_num;'), '160010')
  for (const path of ['db/001.sql', 'db/004-statement-close.sql']) {
    sql(readFileSync(path, 'utf8'))
  }
  sql(`
    INSERT INTO accounts VALUES ('checking','USD'), ('card','USD'), ('other','USD');
    INSERT INTO checkpoints VALUES ('checking','2036-02-01',9007199254740999,false),
      ('card','2036-02-01',-12003,false), ('other','2036-02-01',4516,false);
    INSERT INTO workbook_entries VALUES
      ('PER98_PRIVATE_CANARY','card',2,'card','2036-02-04','Synthetic card purchase',-3749);
    SELECT approve_statement_close('checking','2036-02-02','2036-02-04',
      'fixture','pre-payoff',9007199254740999);
    SELECT approve_statement_close('card','2036-02-02','2036-02-04',
      'fixture','pre-payoff',-15752);
  `)
  const payoff = { id:'PER98_PRIVATE_PAYOFF', source:'checking', target:'card',
    currency:'USD', effective:'2036-02-10', amount:6007n }
  await recordTransfer(db, payoff)
  sql(`
    SELECT approve_statement_close('checking','2036-02-05','2036-02-10',
      'fixture','posted-cutoff',9007199254734992);
    SELECT approve_statement_close('card','2036-02-05','2036-02-10',
      'fixture','posted-cutoff',-9745);
  `)

  // One fresh statement snapshot reads the accepted baseline, its transfer
  // membership (by source, period and canonical posting ID) and the same ledger
  // rows for projector input. Expected balances and card events are independent.
  const snapshot = () => JSON.parse(sql(`
    WITH baseline AS (
      SELECT c.period_start, c.period_end, c.approved_balance, a.id, a.currency
      FROM read_statement_closes('checking') c JOIN accounts a ON a.id='checking'
      WHERE c.source_object='posted-cutoff' AND NOT c.needs_review
    )
    SELECT jsonb_build_object(
      'baseline',(SELECT jsonb_build_object('accountId',b.id,'currency',b.currency,
        'cutoff',b.period_end,'balance',b.approved_balance::text,'bookedTransferIds',(
          SELECT coalesce(jsonb_agg(t.id ORDER BY t.id),'[]')
          FROM transfers t JOIN postings p ON p.id=t.id AND p.account=t.source_id
            AND p.effective=t.effective AND p.delta=-t.amount
          WHERE t.source_id=b.id AND p.effective BETWEEN b.period_start AND b.period_end))
        FROM baseline b),
      'transfers',(SELECT jsonb_agg(jsonb_build_object('id',id,'source',source_id,
        'target',target_id,'currency',currency,'effective',effective,'amount',amount::text)
        ORDER BY id) FROM transfers),
      'history',(SELECT jsonb_agg(jsonb_build_array(account,effective,delta::text)
        ORDER BY account,effective,position,id) FROM postings),
      'checkpoints',(SELECT jsonb_agg(jsonb_build_array(account,through_day,balance::text,needs_review)
        ORDER BY account,through_day) FROM checkpoints));
  `))
  const before = snapshot()
  assert.deepEqual(before.baseline, { accountId:'checking', currency:'USD',
    cutoff:'2036-02-10', balance:'9007199254734992', bookedTransferIds:[payoff.id] })
  assert.deepEqual(before.transfers, [{ ...payoff, amount:'6007' }])
  assert.deepEqual(before.history, [
    ['card','2036-02-04','-3749'], ['card','2036-02-10','6007'],
    ['checking','2036-02-10','-6007'],
  ])
  assert.deepEqual(before.checkpoints, [
    ['card','2036-02-01','-12003',false], ['card','2036-02-04','-15752',false],
    ['card','2036-02-10','-9745',false],
    ['checking','2036-02-01','9007199254740999',false],
    ['checking','2036-02-04','9007199254740999',false],
    ['checking','2036-02-10','9007199254734992',false],
    ['other','2036-02-01','4516',false],
  ])

  const input = {
    checkingBaseline: { ...before.baseline, balance: BigInt(before.baseline.balance) },
    postedTransfers: before.transfers.map(t => ({ ...t, amount: BigInt(t.amount) })),
    confirmedLinks: [{ movementId:'statement-payment', transferId:'PER98_PRIVATE_PAYOFF' }],
    cardPeriod: { currency:'USD', openingDate:'2036-02-01', through:'2036-02-10',
      checkingReserve:1000n, cards:[{ id:'card', openingDebt:12003n,
        limit:30000n, reportDate:'2036-02-10', movements:[
          { id:'statement-purchase', date:'2036-02-04', kind:'purchase', amount:3749n },
          { id:'statement-payment', date:'2036-02-10', kind:'payment', amount:6007n },
          { id:'planned-payment', date:'2036-02-11', kind:'payment', amount:2013n },
        ] }] },
  }
  const booked = projectCardsWithBookedPayment(input)
  assert.equal(booked.checking, 9007199254734992n)
  assert.equal(booked.cards[0].closingDebt, 9745n)
  const later = projectCardsWithBookedPayment({
    ...input, cardPeriod:{ ...input.cardPeriod, through:'2036-02-11' },
  })
  assert.equal(later.checking, 9007199254732979n)
  assert.equal(later.cards[0].reportedDebt, 9745n)
  assert.equal(later.cards[0].closingDebt, 7732n)

  for (const corrupt of [
    x => { x.confirmedLinks[0].transferId = 'unbooked' },
    x => { x.confirmedLinks[0].movementId = 'unlinked' },
    x => { x.cardPeriod.cards[0].movements[1].amount += 1n },
    x => { x.cardPeriod.cards[0].id = 'other' },
    x => { x.confirmedLinks.push({ ...x.confirmedLinks[0] }) },
  ]) {
    const wrong = structuredClone(input)
    corrupt(wrong)
    assert.throws(() => projectCardsWithBookedPayment(wrong), RangeError)
  }
  await assert.rejects(recordTransfer(db, payoff), { code:'23505' })
  await assert.rejects(recordTransfer(db, { ...payoff, amount:6008n }), { code:'23505' })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(projectCardsWithBookedPayment(input), booked)

  const logs = execFileSync('bash', ['-c', 'docker logs "$1" 2>&1', '_', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.doesNotMatch(logs, /PER98_PRIVATE|9007199254734992|Synthetic card purchase/)
  console.log('PASS PostgreSQL 16.10: posted checking 9007199254734992 cents; card liability 9745 cents; later payment 2013 cents only once; replay, refusals, histories and checkpoints verified; private log scan clean.')
}

try {
  await verify()
} catch {
  console.error('Linked card PostgreSQL rehearsal failed; private diagnostics withheld.')
  process.exitCode = 1
} finally {
  try { docker(['rm', '-f', container]) } catch {}
}
