import test from 'node:test';
import assert from 'node:assert/strict';
import {createHubStartIntents} from '../src/hub-start-intents.mjs';

const runA='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',runB='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const scope={identity:'synthetic@example.invalid',workflowId:'fixture-workflow'};
function fixture(){let ids=0;const store=createHubStartIntents(()=>`operation-${++ids}`);store.identify(scope.identity);return store;}
test('uncertain start retries the same exact operation and scope',async()=>{
 const store=fixture(),entry=store.acquire({...scope,connectionId:'device-a'}),bodies=[];
 await assert.rejects(store.send(entry,async body=>{bodies.push(body);throw Error('reply lost');}));
 const retry=store.acquire({...scope,connectionId:'device-a'});assert.equal(retry,entry);
 await store.send(retry,async body=>{bodies.push(body);return {id:runA};});
 assert.deepEqual(bodies,[entry.body,entry.body]);assert.equal(entry.body.operationId,'operation-1');
 assert.throws(()=>store.acquire({...scope,connectionId:'device-b'}),/original device/);
});
test('racing callers share one POST and acknowledged retries only read back',async()=>{
 const store=fixture(),entry=store.acquire(scope);let posts=0,release;
 const post=()=>{posts++;return new Promise(resolve=>{release=resolve;});};
 const a=store.send(entry,post),b=store.send(entry,post);await Promise.resolve();
 const retryControl=store.intent(scope.workflowId);
 release({id:runA});assert.deepEqual(await a,await b);assert.equal(posts,1);
 assert.equal(retryControl.acknowledged,false);assert.equal(store.intent(scope.workflowId).acknowledged,true);
 assert.deepEqual(await store.send(entry,()=>assert.fail('reposted acknowledged start')),{id:runA});
 assert.equal(store.acquire(scope),entry,'refresh failure keeps the acknowledged intent');
 store.refreshed(store.acknowledged(),[]);assert.equal(store.acquire(scope),entry);
});
test('a read started before acknowledgement cannot resolve the start',async()=>{
 const store=fixture(),entry=store.acquire(scope),old=store.acknowledged();
 await store.send(entry,async()=>({id:runA}));store.refreshed(old,[{workflowId:scope.workflowId,id:runA}]);
 assert.equal(entry.visible,undefined);assert.equal(store.acquire(scope),entry);
});
test('old-session success/error and queued sends cannot affect a new generation',async()=>{
 const store=fixture(),old=store.acquire(scope);let release;
 const sending=store.send(old,()=>new Promise(resolve=>{release=resolve;}));await Promise.resolve();
 store.invalidate();store.identify(scope.identity);const next=store.acquire(scope);release({id:'old-run'});await sending;
 assert.equal(store.current(old),false);assert.equal(old.acknowledged,false);assert.equal(store.current(next),true);
 store.refreshed([old],[]);assert.equal(store.acquire(scope),next);
 const queued=store.send(next,()=>assert.fail('sent after logout'));store.invalidate();await queued;
 assert.throws(()=>store.acquire(scope),/sign-in/);
});
test('only exact current readback reports visibility; omission never replaces the operation',async()=>{
 const store=fixture(),entry=store.acquire(scope),exact={workflowId:scope.workflowId,id:runA};
 const other={workflowId:'workflow-b',id:runB};
 await store.send(entry,async()=>({id:exact.id}));
 for(const rows of [[],[other],Array.from({length:100},(_,i)=>({...other,id:'b-'+i})),
  [{...other,id:exact.id}],[{...exact,id:entry.body.operationId}],[exact],[]]){
  store.refreshed(store.acknowledged(),rows);
  assert.equal(entry.visible,rows.includes(exact));assert.equal(store.acquire(scope),entry);
  assert.equal((await store.send(entry,()=>assert.fail('duplicate POST'))).id,exact.id);
 }
});
test('explicit replacement is single-use and device-bound; loss keeps the new intent and prior confirmation',async()=>{
 const store=fixture(),a=store.acquire({...scope,connectionId:'device-a'});
 await store.send(a,async()=>({id:runA}));const old=store.acknowledged();
 const next={...scope,connectionId:'device-b'},b=store.acquire(next,a);
 assert.notEqual(a.body.operationId,b.body.operationId);
 assert.throws(()=>store.acquire(next,a),/changed/);
 assert.throws(()=>store.acquire(next,b),/changed/);
 await assert.rejects(store.send(b,async()=>({})),/Unconfirmed/);
 assert.equal(store.acquire(next),b);assert.deepEqual(store.acknowledged(),[a]);
 assert.throws(()=>store.acquire({...scope,connectionId:'device-a'}),/original device/);
 await store.send(b,async()=>({id:runB,replayed:true}));
 store.refreshed(old,[{workflowId:scope.workflowId,id:runA}]);
 assert.deepEqual(store.acknowledged(),[b]);assert.equal(b.visible,undefined);
 store.invalidate();store.identify(scope.identity);assert.deepEqual(store.acknowledged(),[]);
 assert.throws(()=>store.acquire(next,b),/changed/);
});
test('identity change keeps scopes separate without granting authority',async()=>{
 const store=fixture(),entry=store.acquire(scope);assert.equal(store.identify(scope.identity),false);
 await store.send(entry,async()=>({id:runA}));
 store.identify('other@example.invalid');assert.equal(store.current(entry),false);assert.deepEqual(store.acknowledged(),[]);
 assert.throws(()=>store.acquire(scope),/sign-in/);
});
test('ambiguous start replies hold the original intent until an explicit same-device retry',async()=>{
 const device={...scope,connectionId:'device-a'};
 const valid={id:runA};
 for(const response of [null,{}, {id:' '},{id:'invalid'},{id:runA+' '},{id:42},
   {...valid,workflowId:'other'},{...valid,connectionId:'device-b'},
   {...valid,operationId:'different'},{...valid,status:'denied'},{...valid,error:'revoked'}]){
  const store=fixture(),entry=store.acquire(device),posts=[];
  await assert.rejects(store.send(entry,async body=>{posts.push(body);return response;}),/Unconfirmed/);
  assert.equal(entry.acknowledged,false);assert.equal(entry.result,null);
  assert.throws(()=>store.acquire(device,entry),/changed/);
  store.refreshed(store.acknowledged(),[{id:runA,workflowId:device.workflowId}]);
  assert.deepEqual(store.acknowledged(),[]);assert.equal(store.acquire(device),entry);
  assert.throws(()=>store.acquire({...device,connectionId:'device-b'}),/original device/);
  assert.equal(posts.length,1);
  await store.send(entry,async body=>{posts.push(body);return {...valid,replayed:true};});
  assert.deepEqual(posts,[entry.body,entry.body]);assert.equal(entry.result.id,runA);
 }
});

test('tab recovery cannot post, outlive its session or disclose the selected device',async()=>{
 const data=new Map(),storage=()=>({getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)});
 const workflow={id:scope.workflowId,control:'hub',revision:1,adapter:'local-ai'};
 function page(){
  const p=createHubStartIntents(()=>runB,storage);p.identify(scope.identity);p.restore(workflow);return p;
 }
 const a=page(),start=a.acquire({...scope,workflow,connectionId:'private-device'});
 await assert.rejects(a.send(start,()=>{throw Error('lost');}),/lost/);
 const saved=JSON.stringify([...data]);
 for(const raw of [scope.identity,scope.workflowId,'private-device'])assert.ok(!saved.includes(raw));
 const b=page(),entry=b.intent(workflow.id).entry;
 assert.throws(()=>b.acquire({...scope,workflow}),/could not be verified/);
 await assert.rejects(b.send(entry,()=>assert.fail('automatic POST')),/could not be verified/);
 const result={id:runA,workflowId:workflow.id,operationId:runB,binding:start.body.binding};
 await b.recover(entry,async()=>{b.invalidate();return result;},()=>true);
 assert.deepEqual(b.acknowledged(),[]);
 assert.equal(JSON.stringify([...data]),saved);
 const c=page(),restored=c.intent(workflow.id).entry;
 let active=true;
 await c.recover(restored,async()=>{active=false;return result;},()=>active);
 assert.deepEqual(c.acknowledged(),[]);
 await c.recover(restored,async()=>result,()=>true);
 assert.equal(c.acknowledged()[0].result.id,runA);
});
test('unreadable or unwritable tab markers prevent a new submission',()=>{
 const workflow={id:scope.workflowId,control:'hub',revision:1};
 for(const value of ['not-json','{}',null]){
  const store=createHubStartIntents(()=>runB,()=>({getItem:()=>value,setItem:()=>{throw Error('quota');}}));
  store.identify(scope.identity);
  assert.throws(()=>store.acquire({...scope,workflow}),/could not be verified|Could not save/);
  assert.equal(store.acknowledged().length,0);
 }
});
