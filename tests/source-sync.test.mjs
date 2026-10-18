import test from 'node:test';import assert from 'node:assert/strict';
import {normalizeSource} from '../lib/sync/contract.mjs';
import {readSources} from '../lib/sync/read.mjs';
import {canExecute} from '../lib/access.mjs';
const owner='owner@example.org',other='other@example.org',context={identity:owner,subjects:[owner]};
const record={sourceId:'test-1',definition:{name:'Synthetic source workflow',description:'A safe process definition with no private source content.',site:'ai',kind:'automated',roles:['Owner'],control:'source',steps:[{title:'Check approval',description:'Require current source approval.',role:'Owner',mode:'human'}]},status:'active',revision:1,updatedAt:null,visibility:'owner',owners:[owner]};
test('private source workflows never cross owners even if the source returns too much',()=>{
 assert.equal(normalizeSource('ai',record,{identity:other,subjects:[other]}),null);
 const w=normalizeSource('ai',record,context);assert.equal(w.id,'source:ai:test-1');assert.equal(w.sourceSync.visibility,'owner');assert.equal(w.owners,undefined);
 assert.equal(canExecute(null,context,w),false);
});
test('source contracts reject project spoofing, control grants and arbitrary payloads',()=>{
 assert.throws(()=>normalizeSource('crm',record,context));
 for(const extra of [{payload:'private'},{actions:['treasury.send']},{sourceUrl:'https://internal.invalid'}])assert.throws(()=>normalizeSource('ai',{...record,...extra},context));
 assert.throws(()=>normalizeSource('ai',{...record,definition:{...record.definition,control:'hub',kind:'human'}},context));
 assert.throws(()=>normalizeSource('ai',{...record,owners:[]},context));
});
test('updates and source tombstones keep a stable ID and never become hub execution authority',()=>{
 const first=normalizeSource('ai',record,context),paused=normalizeSource('ai',{...record,status:'paused',revision:2},context),removed=normalizeSource('ai',{...record,status:'removed',revision:3},context);
 assert.equal(first.id,paused.id);assert.equal(first.id,removed.id);assert.equal(paused.status,'paused');assert.equal(removed.status,'removed');
});
test('unavailable or malformed sources are explicit failures, not successful empty snapshots',async()=>{
 const connections=()=>[{project:'ai',sql:{query:async()=>{throw Error('secret connection detail')}}},{project:'crm',sql:{query:async()=>[{document:record}]}},{project:'mercado',sql:{query:async()=>[]}}];
 const r=await readSources(context,{connections});assert.deepEqual(r.sources.map(s=>s.status),['unavailable','unavailable','current']);assert.deepEqual(r.workflows,[]);assert.equal(JSON.stringify(r).includes('secret'),false);
});
test('signed-out readers never reach a source; authenticated readers pass verified linked identities',async()=>{
 let calls=0;const connections=()=>{calls++;return [{project:'ai',sql:{query:async(q,args)=>{assert.deepEqual(args,[context.subjects]);return [{document:record}]}}}];};
 assert.deepEqual(await readSources(null,{connections}),{workflows:[],sources:[]});assert.equal(calls,0);
 assert.equal((await readSources(context,{connections})).workflows.length,1);
});
test('each refresh checks current ownership and withholds prior metadata after revocation or outage',async()=>{
 let current=record,unavailable=false,calls=0;
 const connections=()=>[{project:'ai',sql:{query:async()=>{calls++;if(unavailable)throw Error('offline');return [{document:current}];}}}];
 assert.equal((await readSources(context,{connections})).workflows.length,1);
 current={...record,revision:2,owners:[other]};
 assert.deepEqual((await readSources(context,{connections})).workflows,[]);
 assert.equal((await readSources({identity:other,subjects:[other]},{connections})).workflows.length,1);
 unavailable=true;const result=await readSources({identity:other,subjects:[other]},{connections});
 assert.deepEqual(result.workflows,[]);assert.equal(result.sources[0].status,'unavailable');assert.equal(calls,4);
});

test('numeric research progress remains owner-only and never accepts private content',()=>{
 const progress={fullyVerifiedPeople:0,verificationTarget:200,verificationCheckedAt:'2026-10-16T17:00:00.000Z',verificationAvailable:true,peopleSaved:4,target:74,datasetPeople:130,datasetTarget:200,crmPeople:126,pagesProcessed:64,queued:18,failures:14,skipped:153,measuredAt:'2026-10-16T17:00:00.000Z'};
 const record={sourceId:'local:test',definition:{name:'Local research',description:'A private local research workflow.',site:'ai',kind:'automated',roles:['Owner'],control:'source',steps:[{title:'Research',description:'Read approved public sources.',role:'Owner',mode:'automated'}],progress},status:'active',revision:1,updatedAt:null,visibility:'owner',owners:['owner@example.org']};
 assert.deepEqual(normalizeSource('ai',record,{subjects:['owner@example.org']}).progress,progress);
 assert.equal(normalizeSource('ai',record,{subjects:['other@example.org']}),null);
 assert.throws(()=>normalizeSource('ai',{...record,visibility:'project',owners:[]},{subjects:[]}));
 assert.throws(()=>normalizeSource('ai',{...record,definition:{...record.definition,progress:{...progress,names:['private']}}},{subjects:['owner@example.org']}));
});
