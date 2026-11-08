import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../api/index.mjs';
import {serviceDiagnostic} from '../lib/service-diagnostic.mjs';
async function request(handler,path='workspace'){
 let status,body;await handler({url:'/api/'+path,method:'GET',headers:{}},{setHeader(){},status(v){status=v;return this;},json(v){body=v;}});return {status,body};
}
test('an actual workspace storage failure reports only safe codes and keeps private details off the wire',async()=>{
 const prior=process.env.DATABASE_URL;process.env.DATABASE_URL='postgres://synthetic';
 try{
  const events=[],secret='synthetic-private-password-and-query';
  const error=Object.assign(new Error(secret),{name:'NeonDbError',code:'28P01',query:secret,cause:{code:'ECONNRESET',message:secret}});
  const handler=createHandler({connect:()=>{throw error;},reportFailure:v=>events.push(v)});
  assert.deepEqual(await request(handler),{status:503,body:{error:'The workflow service is temporarily unavailable.'}});
  assert.deepEqual(events,[{event:'workflow_service_unavailable',version:1,route:'workspace',kind:'NeonDbError',code:'28P01',causeCode:'ECONNRESET'}]);
  assert(!JSON.stringify(events).includes(secret));
  assert.equal((await request(createHandler({connect:()=>{throw error;},reportFailure:()=>{throw Error('logger unavailable');}}))).status,503);
 }finally{if(prior===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=prior;}
});
test('arbitrary names, codes and identifiers are not diagnostics',()=>{
 const secret='sensitive-task-id';
 assert.deepEqual(serviceDiagnostic({name:secret,code:secret,cause:{code:secret}},'device/'+secret),{event:'workflow_service_unavailable',version:1,route:'protected-route',kind:'unknown',code:null,causeCode:null});
});
