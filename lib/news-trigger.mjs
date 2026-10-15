import {z} from 'zod';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
const text=z.string().trim().min(1).max(2400);
export const briefingEvent=z.object({articleId:z.string().regex(/^[a-f0-9]{64}$/),cid:z.string().regex(/^b[a-z2-7]{30,120}$/),title:text,publication:text,authors:z.array(text).max(30),publishedAt:z.string().datetime().nullable(),createdAt:z.string().datetime(),sourceUrl:z.string().url().max(2000).refine(s=>/^https?:\/\//.test(s)),summary:text,points:z.array(text).max(4),context:text.optional(),limitations:text.optional()}).strict();
export function triggerAuthorized(header,secret){if(!secret||secret.length<32)return false;const got=Buffer.from(String(header||'')),expected=Buffer.from('Bearer '+secret);return got.length===expected.length&&timingSafeEqual(got,expected);}
export function candidates(raw){const e=briefingEvent.parse(raw);return [
 ['news-key-point-followup',e.points.join('\n')],['news-context-followup',e.context],['news-limitations-followup',e.limitations]
 ].filter(([,v])=>v?.trim()).map(([workflowId,signal])=>{const hash=createHash('sha256').update(`news-review-v1|${e.cid}|${workflowId}`).digest('hex');return {workflowId,operationId:`${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`,source:{...e,briefingUrl:`https://news.bittrees.org/briefings/${e.cid.slice(-20)}`},signal};});}
export async function receiveBriefing(sql,raw){const proposals=candidates(raw);const counts=[];
 for(const p of proposals){const rows=await sql.query(`WITH eligible AS (SELECT id,document,revision FROM workflow_definitions WHERE id=$1 AND status='active' AND document->>'control'='hub' AND document->>'kind'='human' FOR SHARE), inserted AS (
 INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
 SELECT $2::uuid,id,'service:news-review-proposals',$3::uuid,jsonb_build_object('status','paused','proposal',true,'name',document->>'name','kind','human','definitionRevision',revision,'source',$4::jsonb,'signal',$5::text,'steps',(SELECT jsonb_agg(s||'{"status":"pending"}'::jsonb ORDER BY n) FROM jsonb_array_elements(document->'steps') WITH ORDINALITY a(s,n))) FROM eligible
 ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $6::uuid,'service:news-review-proposals','proposal.created',$1,id FROM inserted) SELECT id FROM inserted`,[p.workflowId,randomUUID(),p.operationId,JSON.stringify(p.source),p.signal,randomUUID()]);counts.push({workflowId:p.workflowId,created:rows.length});}
 return {accepted:true,proposals:counts};}
