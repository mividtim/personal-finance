import test from 'node:test'
import assert from 'node:assert/strict'
import project from '../web/ledger.js'
for(const [amount,status] of [[-1,'Overdraft'],[0,'Below reserve'],[99999,'Below reserve'],[100000,'On target']]){
  test('opening balance '+amount,()=>assert.equal(project(amount,[],'2030-01-01').status,status))
}
test('same-day order, horizon, ties and scheduled entries',()=>{
  const entries = [[2,-500000],[1,-200],[1,200],[1,-200]].map(([d,amount])=>({date:'2030-01-0'+d,amount,scheduled:true}))
  const result = project(100000,entries,'2030-01-01')
  assert.deepEqual(result.rows.map(r=>r.balance),[99800,100000,99800])
  assert.equal(result.margin,-200)
  assert.equal(result.minimum,99800)
  assert.equal(entries[0].amount,-500000)
})
test('demo walkthrough with synthetic same-day changes', () => {
  const today = '2030-02-01'
  const entries = [-145000,-12500,225000,-6900].map((amount,i) =>
    ({date:['2030-02-02','2030-02-05','2030-02-07','2030-02-13'][i],amount}))
  const through = day => project(290000, entries, day)
  assert.equal(through('2030-03-31').minimum,132500)
  entries.push({date:today,amount:-50000})
  assert.equal(through('2030-03-31').minimum,82500)
  entries.at(-1).scheduled = true
  assert.equal(through(today).minimum,240000)
  entries.push({date:today,amount:50000},{date:today,amount:-50000})
  assert.equal(through(today).rows.filter(r => r.balance === 240000).length,2)
  entries.push({date:today,amount:-240001})
  assert.equal(through(today).minimum,-1)
  assert.equal(through(today).status,'Overdraft')
})
