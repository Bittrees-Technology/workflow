import {createHash} from 'node:crypto';
import {tickWorkflowTriggers,workflowTriggersEnabled} from './workflow-triggers.mjs';
import {fail} from './model.mjs';

export function triggerSql(client){
 const sql=(parts,...args)=>sql.query(parts.reduce((q,p,i)=>q+(i?'$'+i:'')+p,''),args);
 sql.query=async(q,args=[])=>(await client.query(q,args)).rows;return sql;
}
export function triggerTransactions(pool){
 return async callback=>{
  const client=await pool.connect();try{
   await client.query('BEGIN');const value=await callback(triggerSql(client));await client.query('COMMIT');return value;
  }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
 };
}
// Review/control commands must use the existing owner session, not a local name
// or an MCP worker credential. The raw session stays transient and is never saved.
export async function triggerOperator(sql,raw){
 if(typeof raw!=='string'||!/^[a-f0-9]{64}$/.test(raw))throw fail('Fresh owner session required.',401);
 const [row]=await sql.query("SELECT identity,authenticated_at FROM workflow_sessions WHERE hash=$1 AND expires_at>clock_timestamp()",[createHash('sha256').update(raw).digest('hex')]);
 const at=Date.parse(row?.authenticated_at),now=Date.now();
 if(!row||!Number.isFinite(at)||at>now+30000||now-at>600000)throw fail('Fresh owner session required.',401);
 return row.identity;
}
export function createWorkflowTriggerHost({transaction,owner,refreshAuthority,enabled=workflowTriggersEnabled()}={}){
 return {async tick(){
  if(!enabled)return {state:'disabled'};
  if(typeof owner!=='string'||!owner||typeof refreshAuthority!=='function')return {state:'held',reason:'scoped-host-unavailable'};
  // Source refresh/RPC, if configured by the existing host, happens before locks.
  await refreshAuthority(owner);return tickWorkflowTriggers(transaction,owner,{enabled});
 }};
}
// Composes into the existing MCP Operations engine. No timer, listener, watcher,
// parallel journal, synthetic scheduled-success timestamp or new polling loop.
export function withWorkflowTriggerTick(engine,host){
 return {store:engine.store,async tick(resolveActor){
  const result=await engine.tick(resolveActor);
  return {...result,workflowTriggers:await host.tick()};
 }};
}
