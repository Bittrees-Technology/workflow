import fs from 'node:fs/promises';import {execFileSync} from 'node:child_process';import {randomUUID} from 'node:crypto';import {pathToFileURL} from 'node:url';
export function assess({db,model,services,pendingAge=0},now=Date.now()){
 const issues=[];
 if(!db)issues.push('database_unavailable');
 if(!model)issues.push('model_unavailable');
 if(services.some(s=>s!=='active'&&s!=='activating'))issues.push('service_unavailable');
 if(db?.eligible>0&&(!db.generatedAt||now-Date.parse(db.generatedAt)>45*60000))issues.push('generation_stalled');
 if(db?.archivePending>0&&now-Date.parse(db.oldestArchive)>26*3600000)issues.push('archive_overdue');
 if(pendingAge>35*60000)issues.push('pending_write_stale');
 return issues;
}
async function run(){
 const root=process.env.NEWS_HEALTH_ROOT||'/srv/storage/bittrees-news-health';await fs.mkdir(root,{recursive:true});
 const config=JSON.parse(await fs.readFile('/srv/storage/bittrees-news-proposals/config.json','utf8'));
 const write=async(name,v)=>{await fs.writeFile(`${root}/${name}.tmp`,JSON.stringify(v),{mode:0o600});await fs.rename(`${root}/${name}.tmp`,`${root}/${name}`);};
 let previous={};try{previous=JSON.parse(await fs.readFile(root+'/latest.json','utf8'));}catch{}
 const recoveryActions=[],services=[];
 for(const [name,label] of [['bittrees-news-stories','generation'],['bittrees-news-story-archive','archive'],['bittrees-news-models','models']]){
  let state='unknown';try{state=execFileSync('systemctl',['--user','show',name+'.service','-p','ActiveState','--value'],{timeout:5000}).toString().trim();
   if(['inactive','failed'].includes(state)){execFileSync('systemctl',['--user','start',name+'.service'],{timeout:10000});recoveryActions.push(label+'_started');state=execFileSync('systemctl',['--user','show',name+'.service','-p','ActiveState','--value'],{timeout:5000}).toString().trim();}
  }catch{}services.push(state);
 }
 let model=false;try{const r=await fetch('http://127.0.0.1:8092/health',{signal:AbortSignal.timeout(5000)});model=r.ok&&(await r.json()).ok===true;}catch{}
 let db=null;
 const {default:pg}=await import(process.env.PG_MODULE||'/srv/storage/bittrees-recovery/runtime-pg/node_modules/pg/lib/index.js');
 const client=new pg.Client({connectionString:config.newsReadOnlyUrl,statement_timeout:15000,connectionTimeoutMillis:10000});
 try{await client.connect();const r=(await client.query(`SELECT max(s.generated_at) AS "generatedAt",count(*) FILTER(WHERE s.generated_at>now()-interval '1 hour')::int AS "generatedLastHour",count(*) FILTER(WHERE s.document IS NULL AND (s.attempts<3 OR s.claimed_at<now()-interval '30 minutes') AND s.available_at<=now())::int AS eligible,count(*) FILTER(WHERE s.document IS NOT NULL AND s.cid IS NULL)::int AS "archivePending",min(s.generated_at) FILTER(WHERE s.document IS NOT NULL AND s.cid IS NULL) AS "oldestArchive" FROM story_documents s JOIN items i ON i.id=s.item_id WHERE i.owner_id IS NULL`)).rows[0];db=r;}catch{}finally{await client.end().catch(()=>{});}
 let pendingAge=0;for(const name of ['generation-pending.json','archive-pending.json'])try{pendingAge=Math.max(pendingAge,Date.now()-(await fs.stat(process.env.HOME+'/.local/state/bittrees-news/'+name)).mtimeMs);}catch{}
 const issues=assess({db,model,services,pendingAge});const changed=JSON.stringify(issues)!==JSON.stringify(previous.issues||[]);
 const state=issues.length?'attention':previous.issues?.length?'recovered':'healthy';
 const event={eventId:randomUUID(),checkedAt:new Date().toISOString(),state,issues,recoveryActions,generatedLastHour:db?.generatedLastHour??null,archivePending:db?.archivePending??null};
 // AI is advisory only; failure to obtain advice cannot suppress an incident.
 let aiAdvice=null;
 if(issues.length&&changed)try{
  const c=JSON.parse(await fs.readFile(process.env.HOME+'/.config/bittrees-news/editor.json','utf8'));
  const registry=JSON.parse(await fs.readFile(c.model_registry,'utf8'));
  const r=await fetch('http://127.0.0.1:8092/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','X-News-Task':'monitor'},signal:AbortSignal.timeout(15000),body:JSON.stringify({model:registry.routes.briefing,max_tokens:128,temperature:0,messages:[{role:'system',content:'Explain these monitoring codes briefly. Facts are limited to supplied metrics. No commands, authority grants, credentials or claims of successful repair. /no_think'},{role:'user',content:JSON.stringify(event)}]})});
  if(r.ok)aiAdvice=String((await r.json()).choices?.[0]?.message?.content||'').slice(0,1600);
 }catch{}
 let hub={ok:previous.hub?.ok??false,lastAcceptedAt:previous.hub?.lastAcceptedAt??null};
 // A single durable pending receipt retries before a newer receipt; no alert loss.
 let queued;try{queued=JSON.parse(await fs.readFile(root+'/pending.json','utf8'));}catch{}
 if(queued&&Date.now()-Date.parse(queued.checkedAt)>1800000){queued=event;await write('pending.json',queued);}
 if(!queued&&(changed||recoveryActions.length||Date.now()-Date.parse(hub.lastAcceptedAt||0)>3600000)){queued=event;await write('pending.json',queued);}
 if(queued)try{const r=await fetch('https://workflow.bittrees.org/api/triggers/news-health',{method:'POST',headers:{authorization:'Bearer '+config.token,'content-type':'application/json'},body:JSON.stringify(queued),redirect:'error',signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('hub');const result=await r.json();if(!result.accepted)throw Error('hub');hub={ok:true,lastAcceptedAt:event.checkedAt};await fs.unlink(root+'/pending.json');if(JSON.stringify(queued.issues)!==JSON.stringify(event.issues))await write('pending.json',event);}catch{hub={...hub,ok:false};}
 const receipt={...event,owner:'Acer News operations',db,model,services,pendingAge,aiAdvice,hub};
 await write('latest.json',receipt);await fs.appendFile(root+'/'+event.checkedAt.slice(0,10)+'.jsonl',JSON.stringify(receipt)+'\n',{mode:0o600});
 console.log(JSON.stringify({state,issues,hubOk:hub.ok}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run().catch(()=>{console.error('News health check failed before receipt; external heartbeat must detect staleness.');process.exitCode=1;});
