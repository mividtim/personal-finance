import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'
import {recordTransfer} from '../src/transfers.ts'

test('repeat migration, balanced transfer and checkpoint review', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  const migration = await readFile(new URL('../db/001.sql',import.meta.url),'utf8')
  await db.exec(migration)
  await db.exec(`
    INSERT INTO accounts VALUES ('a','USD'),('b','USD'),('c','EUR');
    INSERT INTO checkpoints(account,through_day,balance)
      VALUES ('a','2030-01-01',0),('a','2030-01-02',0),('b','2030-01-02',0),('c','2030-01-02',0);
  `)
  const tx = {id:'x',source:'a',target:'b',currency:'USD',amount:9007199254740993n,effective:'2030-01-03'}
  const flagged = async () => (await db.query('SELECT account FROM checkpoints WHERE needs_review ORDER BY account')).rows.map(r=>r.account)
  await recordTransfer(db,tx)
  await db.exec(migration)
  assert.deepEqual(await flagged(),[])
  assert.deepEqual((await db.query('SELECT delta::text FROM postings ORDER BY account')).rows,
    [{delta:'-9007199254740993'},{delta:'9007199254740993'}])
  await assert.rejects(recordTransfer(db,{...tx,id:'y',target:'c'}),{code:'23503'})
  await assert.rejects(recordTransfer(db,{...tx,id:'z',target:'a'}),{code:'23514'})
  await assert.rejects(recordTransfer(db,tx),{code:'23505'})
  await db.exec("UPDATE transfers SET effective='2030-01-02'")
  assert.deepEqual(await flagged(),['a','b'])
  await db.exec('UPDATE checkpoints SET needs_review=false; DELETE FROM transfers')
  assert.deepEqual(await flagged(),['a','b'])
})
