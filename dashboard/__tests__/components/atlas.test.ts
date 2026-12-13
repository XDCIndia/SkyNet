import { test } from 'vitest'
import assert from 'node:assert/strict'
import { stageTone, hasSource, matches, clientMark, chainMark, interval, countBy, selectNodes, status } from '@/components/atlas/atlas.mjs'

const names=['xOne','xOne (Rust)','xOne (C++)','xOne (TS)','xOne (Py)','XDC','Geth','Reth','Erigon','Nethermind','Besu','Unknown','Other']
test('canonical brands only, including every current xOne language',()=>{
 assert.deepEqual(names.map(clientMark),[...Array(5).fill('xone'),'xdc-logo','geth','reth','erigon','nethermind','besu',undefined,undefined])
 for(const name of ['xOne Labs','XDC fork','Geth v2','toString','constructor',''])assert.equal(clientMark(name),undefined)
 assert.deepEqual(['XDC','TXDC','ETH',null,'','other'].map(chainMark),['xdc-logo','xdc-logo','ethereum',undefined,undefined,undefined])
})

test('every client count equals its drill-down, including a real client named Other',()=>{
 let seed=1313
 const rand=(n:number)=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n
 for(let size=0;size<=300;size++){
  const fleet=Array.from({length:size},()=>({
   family:names[rand(names.length)]!,chainId:[50,5051,701522068,null][rand(4)]??null,
   active:rand(7)>0,syncing:rand(5)===0
  }))
  for(const chain of [0,50,5051,701522068,999]){
   const sample=selectNodes(fleet,chain,'')
   const groups=countBy(sample,'family')
   assert.equal(groups.reduce((s,[,n])=>s+n,0),sample.length)
   assert.equal(sample.length,chain?fleet.filter(n=>n.chainId===chain).length:size)
   for(const [name,count] of groups){
    const matches=selectNodes(fleet,chain,name)
    assert.equal(matches.length,count)
    assert.ok(matches.every(n=>n.family===name&&(!chain||n.chainId===chain)))
   }
   assert.equal(sample.filter(n=>status(n)!=='Inactive').length,sample.filter(n=>n.active).length)
   assert.equal(sample.filter(n=>status(n)==='Syncing').length,sample.filter(n=>n.active&&n.syncing).length)
  }
 }
})
test('gaps, repeated heights, reversed clocks and missing timestamps remain unmeasured',()=>{
 const older={number:100,timestamp:'2026-01-01T00:00:00Z'}
 for(let delta=-2;delta<=4;delta++){
  for(let ms=-3000;ms<=3000;ms+=125){
   const b={number:100+delta,timestamp:new Date(Date.parse(older.timestamp)+ms).toISOString()}
   assert.equal(interval(b,older),delta===1&&ms>=0?ms/1000:null)
  }
 }
 for(const timestamp of ['bad',null,undefined,''])assert.equal(interval({number:101,timestamp},older),null)
})

test('explorer search keeps heights exact and handles missing fields',()=>{
 for(let i=0;i<10000;i+=17){
  const b={number:i,hash:'0xDeadBeef'}
  assert.ok(matches(b,' #'+i.toLocaleString('en-US')+' '))
  assert.ok(!matches(b,String(i+1)))
  assert.ok(matches(b,'0xDEAD'))
  assert.ok(!matches(b,'  '))
 }
 const node={name:'Mumbai-1',family:'xOne (Rust)'}
 assert.ok(matches(node,'mumbai'))
 assert.ok(matches(node,'XONE'))
 assert.ok(!matches(node,'<script>'))
})

test('source coverage distinguishes attribution from protection',()=>{
 for(const kind of ['schedule','issue','declared','measured'])assert.ok(hasSource({source:{kind}}))
 for(const kind of ['none','unknown','',undefined])assert.ok(!hasSource({source:{kind}}))
 assert.ok(!hasSource(null))
 assert.ok(!hasSource({}))
})

test('observations, proposals and classical signatures never imply default adoption',()=>{
 for(const s of ['Classical','Devnet','Public testnet','Live on mainnet','Research','Draft spec','Not tracked','unknown',undefined]){
  assert.notEqual(stageTone(s),'adopted')
 }
 assert.equal(stageTone('On by default'),'adopted')
 assert.equal(stageTone('Already PQ'),'adopted')
})
