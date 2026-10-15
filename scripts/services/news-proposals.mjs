// Runs on Acer. Reads archived public News revisions; never fetches publishers.
import fs from 'node:fs/promises';
const root=process.env.NEWS_PROPOSALS_ROOT||'/srv/storage/bittrees-news-proposals';
const {default:pg}=await import(process.env.PG_MODULE||'/srv/storage/bittrees-recovery/runtime-pg/node_modules/pg/lib/index.js');
const config=JSON.parse(await fs.readFile(root+'/config.json','utf8'));
const db=new pg.Client({connectionString:config.newsReadOnlyUrl,statement_timeout:15000});
const save=async(name,value)=>{await fs.writeFile(`${root}/${name}.tmp`,JSON.stringify(value),{mode:0o600});await fs.rename(`${root}/${name}.tmp`,`${root}/${name}`);};
let count=0;
try{await db.connect();let cursor=JSON.parse(await fs.readFile(root+'/cursor.json','utf8'));
const rows=(await db.query(`SELECT v.*,to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time FROM briefing_versions v JOIN items i ON i.id=v.item_id WHERE i.owner_id IS NULL AND (v.created_at,v.cid)>($1::timestamptz,$2::text) ORDER BY v.created_at,v.cid LIMIT 5`,[cursor.time,cursor.cid])).rows;
for(const row of rows){const d=row.document,b=d.briefing;const event={articleId:row.item_id,cid:row.cid,title:d.title,publication:d.source.publication||'Not supplied',authors:d.source.authors||[],publishedAt:d.source.publishedAt?new Date(d.source.publishedAt).toISOString():null,createdAt:new Date(d.generatedAt).toISOString(),sourceUrl:d.source.url,summary:b.overview,points:b.points,...(b.context?{context:b.context}:{}),...(b.limitations?{limitations:b.limitations}:{})};
const r=await fetch('https://workflow.bittrees.org/api/triggers/news-briefing',{method:'POST',headers:{authorization:'Bearer '+config.token,'content-type':'application/json'},body:JSON.stringify(event),redirect:'error',signal:AbortSignal.timeout(25000)});
if(!r.ok)throw Error('trigger_http_'+r.status);const result=await r.json();if(!result.accepted)throw Error('trigger_not_accepted');
cursor={time:row.cursor_time,cid:row.cid};await save('cursor.json',cursor);count++;}
await save('status.json',{ok:true,checkedAt:new Date().toISOString(),processed:count,cursor});console.log(JSON.stringify({ok:true,processed:count}));
}catch(e){await save('status.json',{ok:false,checkedAt:new Date().toISOString(),processed:count,error:e.message?.startsWith('trigger_')?e.message:'source_or_transport_failure'});console.error('Briefing proposal check failed; cursor retained for retry.');process.exitCode=1;}finally{await db.end();}
