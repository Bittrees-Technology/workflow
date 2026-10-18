import fs from 'node:fs/promises';import {randomUUID} from 'node:crypto';import {pathToFileURL} from 'node:url';
export function alertIssues(receipt,now=Date.now()){
 if(!receipt||!Number.isFinite(Date.parse(receipt.checkedAt))||now-Date.parse(receipt.checkedAt)>15*60000)return ['monitor_heartbeat_missing'];
 return [...new Set([...(receipt.issues||[]),...(!receipt.hub?.ok?['workflow_reporting_unavailable']:[])])].sort();
}
export function planAlert(receipt,state={},now=Date.now(),activate=false){
 const issues=alertIssues(receipt,now),signature=issues.join('|');
 if(state.pending)return state.pending;
 if(state.uncertain)return null;
 const previous=state.lastSent;
 if(!activate&&((!issues.length&&!previous?.issues?.length)||(previous?.signature===signature&&now-previous.sentAt<4*3600000)))return null;
 const type=activate?'enabled':issues.length?'attention':'recovered';
 return {id:randomUUID(),createdAt:now,type,issues,signature,subject:type==='enabled'?'TBN monitoring enabled on Acer':type==='recovered'?'TBN briefing processing recovered':'TBN briefing processing needs attention',text:type==='enabled'?'Acer now sends briefing alerts directly to this address, independently of your Mac and Codex. Checks run every five minutes. You will receive incident alerts, four-hour reminders while unresolved, and recovery notices. If Acer or its internet connection is offline, Acer cannot send until connectivity returns.':`${type==='recovered'?'The latest Acer check reports recovery.':'Acer detected: '+issues.join(', ')+'.'}\nObserved: ${receipt?.checkedAt||'No health receipt available'}\nGenerated in preceding hour: ${receipt?.generatedLastHour??'unknown'}\nReview: https://workflow.bittrees.org\nAutomatic recovery remains bounded; credentials, billing and permissions may require attention.`};
}
export async function sendAlert(event,config,fetcher=fetch){
 const r=await fetcher('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+config.apiKey,'Content-Type':'application/json','Idempotency-Key':'tbn-health-'+event.id},body:JSON.stringify({from:config.from,to:[config.to],subject:event.subject,text:event.text}),redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw Error('provider_http_'+r.status);
 const result=await r.json();if(typeof result.id!=='string')throw Error('provider_missing_receipt');return result.id;
}
async function run(){
 const root=process.env.NEWS_ALERT_ROOT||'/srv/storage/bittrees-news-health';
 const config=JSON.parse(await fs.readFile(process.env.HOME+'/.config/bittrees-news/alerts.json','utf8'));
 const write=async(name,v)=>{await fs.writeFile(root+'/'+name+'.tmp',JSON.stringify(v),{mode:0o600});await fs.rename(root+'/'+name+'.tmp',root+'/'+name);};
 let state={},receipt=null;try{state=JSON.parse(await fs.readFile(root+'/alerts-state.json','utf8'));}catch{}try{receipt=JSON.parse(await fs.readFile(root+'/latest.json','utf8'));}catch{}
 // Daily reporting is separate from the health-monitor process.
 try{const daily=JSON.parse(await fs.readFile('/srv/storage/bittrees-news-daily/latest.json','utf8'));if(!daily.ok||Date.now()-Date.parse(daily.checkedAt)>30*3600000)receipt={...(receipt||{}),issues:[...(receipt?.issues||[]),'daily_report_needs_attention']};}catch{}
 const now=Date.now(),event=planAlert(receipt,state,now,process.argv.includes('--activate'));
 if(!event){await write('alerts-latest.json',{checkedAt:new Date().toISOString(),ok:!state.uncertain,state:state.uncertain?'delivery_uncertain':'no_new_alert'});return;}
 if(now-event.createdAt>23*3600000){state.uncertain=true;await write('alerts-state.json',state);await write('alerts-latest.json',{checkedAt:new Date().toISOString(),ok:false,state:'delivery_uncertain'});throw Error('delivery_uncertain');}
 // Persist exact payload/key before sending; retries cannot create duplicate messages.
 state.pending=event;await write('alerts-state.json',state);
 try{const providerId=await sendAlert(event,config);state.lastSent={...event,sentAt:Date.now(),providerId};delete state.pending;await write('alerts-state.json',state);await write('alerts-latest.json',{checkedAt:new Date().toISOString(),ok:true,state:'provider_accepted',type:event.type,providerId});await fs.appendFile(root+'/alerts-history.jsonl',JSON.stringify({at:new Date().toISOString(),type:event.type,issues:event.issues,providerId})+'\n',{mode:0o600});console.log('Alert accepted by email provider: '+event.type);
 }catch(e){await write('alerts-latest.json',{checkedAt:new Date().toISOString(),ok:false,state:'retry_pending',error:/^provider_/.test(e.message)?e.message:'transport_failure'});throw Error('Alert delivery pending; durable idempotent retry retained');}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)run().catch(()=>{console.error('Direct alert delivery needs retry or attention; see private status receipt.');process.exitCode=1;});
