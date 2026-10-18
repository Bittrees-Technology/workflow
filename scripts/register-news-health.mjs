import {neon} from '@neondatabase/serverless';import {healthWorkflow as w} from '../lib/news-health.mjs';
const sql=neon(process.env.DATABASE_URL);
await sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb) ON CONFLICT(id) DO NOTHING`;
const [r]=await sql`SELECT document FROM workflow_definitions WHERE id=${w.id}`;
if(JSON.stringify(r.document.steps)!==JSON.stringify(JSON.parse(JSON.stringify(w.steps)))){
 // jsonb key order is immaterial.
 if(r.document.control!==w.control||r.document.steps.some((s,i)=>Object.entries(w.steps[i]||{}).some(([k,v])=>s[k]!==v))||r.document.steps.length!==w.steps.length)throw Error('Definition differs; no overwrite performed');
}
console.log(JSON.stringify({registered:w.id,control:r.document.control,grantsChanged:0}));
