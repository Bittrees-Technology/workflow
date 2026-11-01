import test from 'node:test';import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {boundedSql} from '../lib/bounded-sql.mjs';
import {neon,neonConfig} from '@neondatabase/serverless';

test('actual HTTP driver sends the deadline and parameterized query in one atomic batch',async()=>{
 const before=neonConfig.fetchFunction,requests=[];
 neonConfig.fetchFunction=async(url,options)=>{
  requests.push({url,method:options.method,body:JSON.parse(options.body)});
  const field=name=>({name,dataTypeID:25});
  return Response.json({results:[{command:'SELECT',rowCount:1,fields:[field('statement'),field('lock')],rows:[['10000','1500']]},{command:'SELECT',rowCount:1,fields:[field('value')],rows:[["quoted ' fixture"]]}]});
 };
 try{
  const sql=boundedSql(neon('postgresql://fixture:fixture@fixture.invalid/fixture'));
  assert.deepEqual(await sql`SELECT ${"quoted ' fixture"} AS value`,[{value:"quoted ' fixture"}]);
  assert.equal(requests.length,1);assert.equal(requests[0].method,'POST');
  const queries=requests[0].body.queries;assert.equal(queries.length,2);
  assert.match(queries[0].query,/set_config\('statement_timeout'/);assert.deepEqual(queries[0].params,['10000','1500']);
  assert.equal(queries[1].query,'SELECT $1 AS value');assert.deepEqual(queries[1].params,["quoted ' fixture"]);
 }finally{neonConfig.fetchFunction=before;}
});

test('runtime queries enforce local server limits without leaking settings or committing failed work',async()=>{
 const db=new PGlite();let batches=0;
 // Model the driver's lazy query descriptors, executing the exact PostgreSQL
 // batch in one local transaction. No network or hosted database is involved.
 const raw=(parts,...values)=>raw.query(parts.reduce((s,p,i)=>s+(i?'$'+i:'')+p,''),values);
 raw.query=(text,values=[])=>({text,values});
 raw.transaction=async queries=>{batches++;await db.exec('BEGIN');try{const results=[];for(const q of queries)results.push((await db.query(q.text,q.values)).rows);await db.exec('COMMIT');return results;}catch(e){await db.exec('ROLLBACK');throw e;}};
 const sql=boundedSql(raw);
 try{
  const [inside]=await sql`SELECT current_setting('statement_timeout') AS statement,current_setting('lock_timeout') AS lock`;
  assert.deepEqual(inside,{statement:'10s',lock:'1500ms'});
  const [outside]=(await db.query("SELECT current_setting('statement_timeout') AS statement,current_setting('lock_timeout') AS lock")).rows;
  assert.deepEqual(outside,{statement:'0',lock:'0'});
  await db.exec('CREATE TABLE fixture(id integer PRIMARY KEY,value text)');
  const value="private ' quote $1";
  assert.deepEqual(await sql`INSERT INTO fixture VALUES(${1},${value}) RETURNING id,value`,[{id:1,value}]);
  await assert.rejects(sql.query('WITH changed AS (INSERT INTO fixture VALUES($1,$2) RETURNING id) SELECT 1/(id-id) FROM changed',[2,'rollback']));
  assert.deepEqual((await db.query('SELECT id,value FROM fixture ORDER BY id')).rows,[{id:1,value}]);
  assert.deepEqual(await sql.query('SELECT value FROM fixture WHERE id=$1',[1]),[{value}]);
  assert.equal(batches,4);
  assert.deepEqual((await db.query("SELECT current_setting('statement_timeout') AS statement,current_setting('lock_timeout') AS lock")).rows,[outside]);
 }finally{await db.close();}
});
