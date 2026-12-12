import test from 'node:test';
import assert from 'node:assert/strict';
import {createHubStartIntents} from '../src/hub-start-intents.mjs';

const scope={identity:'synthetic@example.invalid',workflowId:'fixture-workflow'};
function fixture(){let ids=0;const store=createHubStartIntents(()=>`operation-${++ids}`);store.identify(scope.identity);return store;}
test('uncertain start retries the same exact operation and scope',async()=>{
 const store=fixture(),entry=store.acquire({...scope,connectionId:'device-a'}),bodies=[];
 await assert.rejects(store.send(entry,async body=>{bodies.push(body);throw Error('reply lost');}));
 const retry=store.acquire({...scope,connectionId:'device-a'});assert.equal(retry,entry);
 await store.send(retry,async body=>{bodies.push(body);return {id:'original-run'};});
 assert.deepEqual(bodies,[entry.body,entry.body]);assert.equal(entry.body.operationId,'operation-1');
 assert.throws(()=>store.acquire({...scope,connectionId:'device-b'}),/original device/);
});
test('racing callers share one POST and acknowledged retries only read back',async()=>{
 const store=fixture(),entry=store.acquire(scope);let posts=0,release;
 const post=()=>{posts++;return new Promise(resolve=>{release=resolve;});};
 const a=store.send(entry,post),b=store.send(entry,post);await Promise.resolve();
 release({id:'run-a'});assert.deepEqual(await a,await b);assert.equal(posts,1);
 assert.deepEqual(await store.send(entry,()=>assert.fail('reposted acknowledged start')),{id:'run-a'});
 assert.equal(store.acquire(scope),entry,'refresh failure keeps the acknowledged intent');
 store.refreshed(store.acknowledged());assert.notEqual(store.acquire(scope).body.operationId,entry.body.operationId,'a fresh explicit intent follows resolved refresh');
});
test('a read started before acknowledgement cannot resolve the start',async()=>{
 const store=fixture(),entry=store.acquire(scope),old=store.acknowledged();
 await store.send(entry,async()=>({id:'run-a'}));store.refreshed(old);assert.equal(store.acquire(scope),entry);
});
test('old-session success/error and queued sends cannot affect a new generation',async()=>{
 const store=fixture(),old=store.acquire(scope);let release;
 const sending=store.send(old,()=>new Promise(resolve=>{release=resolve;}));await Promise.resolve();
 store.invalidate();store.identify(scope.identity);const next=store.acquire(scope);release({id:'old-run'});await sending;
 assert.equal(store.current(old),false);assert.equal(old.acknowledged,false);assert.equal(store.current(next),true);
 store.refreshed([old]);assert.equal(store.acquire(scope),next);
 const queued=store.send(next,()=>assert.fail('sent after logout'));store.invalidate();await queued;
 assert.throws(()=>store.acquire(scope),/sign-in/);
});
test('identity change keeps scopes separate without granting authority',async()=>{
 const store=fixture(),entry=store.acquire(scope);assert.equal(store.identify(scope.identity),false);
 store.identify('other@example.invalid');assert.equal(store.current(entry),false);
 assert.throws(()=>store.acquire(scope),/sign-in/);
});
