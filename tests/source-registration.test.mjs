import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';
import {registerSourceWorkflow} from '../lib/sync/register.mjs';
const row={sourceId:'human-review',definition:{name:'Human process review',description:'Review a project process using its source controls.',site:'future-app',kind:'human',roles:['Reviewer'],control:'source',steps:[{title:'Review request',role:'Reviewer',description:'Review the source request.',mode:'human'}]},revision:1,status:'active',visibility:'owner',owners:['owner@example.org'],updatedAt:null};
test('future source app registers once, updates monotonically, keeps removal history and filters current ownership',async()=>{
 const db=new PGlite();try{await db.exec(readFileSync(new URL('../migrations/sources/001-registry.sql',import.meta.url),'utf8'));const sql={query:async(q,args)=>(await db.query(q,args)).rows};
 assert.equal((await registerSourceWorkflow(sql,row)).length,1);assert.equal((await registerSourceWorkflow(sql,row)).length,0);
 const read=async(subject)=>(await db.query('SELECT document FROM workflow_sync.catalogue($1::text[])',[[subject]])).rows;
 assert.equal((await read('owner@example.org')).length,1);assert.equal((await read('stranger@example.org')).length,0);
 await registerSourceWorkflow(sql,{...row,revision:2,status:'paused'});assert.equal((await read('owner@example.org'))[0].document.status,'paused');
 await registerSourceWorkflow(sql,{...row,revision:3,status:'removed'});assert.equal((await read('owner@example.org'))[0].document.status,'removed');
 assert.equal((await registerSourceWorkflow(sql,{...row,revision:2,status:'active'})).length,0);
 await registerSourceWorkflow(sql,{...row,revision:4,owners:['new@example.org']});assert.equal((await read('owner@example.org')).length,0);assert.equal((await read('new@example.org')).length,1);
 }finally{await db.close();}
});
