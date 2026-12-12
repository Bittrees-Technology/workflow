import {readFileSync,statSync} from 'node:fs';
import {Pool,neonConfig} from '@neondatabase/serverless';
import {accessSnapshot} from '../lib/workflow-authority.mjs';
import {workflowTriggersEnabled,reviewWorkflowSchedule,reviewWorkflowGraph,controlWorkflowTrigger,workflowTriggerBoard} from '../lib/workflow-triggers.mjs';
import {triggerSql,triggerTransactions,triggerOperator,createWorkflowTriggerHost} from '../lib/workflow-trigger-host.mjs';

// One bounded invocation for an existing reviewed local recurring host. No loop
// and no connection or source read at all when the feature is dormant.
if(!workflowTriggersEnabled()){console.log(JSON.stringify({state:'disabled'}));}
else{
 let pool,authorityPool;
 try{
  const [command='tick',file,...extra]=process.argv.slice(2);
  if(extra.length||!['tick','board','review-schedule','review-graph','control'].includes(command)||['tick','board'].includes(command)&&file)throw Error('Invalid command');
  if(!process.env.DATABASE_URL)throw Error('Storage unavailable');
  neonConfig.webSocketConstructor=globalThis.WebSocket;
  pool=new Pool({connectionString:process.env.DATABASE_URL,max:1});
  if(process.env.ROLES_DATABASE_URL)authorityPool=new Pool({connectionString:process.env.ROLES_DATABASE_URL,max:1});
  const sql=triggerSql(pool),transaction=triggerTransactions(pool);
  const refreshAuthority=owner=>accessSnapshot(sql,owner,{authoritySql:authorityPool?triggerSql(authorityPool):sql});
  let result;
  if(command==='tick'){
   result=await createWorkflowTriggerHost({transaction,owner:process.env.WORKFLOW_TRIGGER_OWNER,refreshAuthority}).tick();
  }else{
   const owner=await triggerOperator(sql,process.env.WORKFLOW_TRIGGER_SESSION);await refreshAuthority(owner);
   if(command==='board')result=await workflowTriggerBoard(transaction,owner);
   else{
    if(!file||statSync(file).size>256000)throw Error('Bounded review file required');
    const body=JSON.parse(readFileSync(file,'utf8'));
    result=await ({'review-schedule':reviewWorkflowSchedule,'review-graph':reviewWorkflowGraph,control:controlWorkflowTrigger}[command])(transaction,owner,body);
   }
  }
  console.log(JSON.stringify(result));
 }catch(error){console.error(JSON.stringify({state:'held',reason:'trigger-command-unavailable',status:error.status??503}));process.exitCode=1;}
 finally{await pool?.end();await authorityPool?.end();}
}
