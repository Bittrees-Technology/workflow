import {neon} from '@neondatabase/serverless';
import {newsBriefingWorkflows} from '../lib/news-briefings.mjs';
if(!process.env.DATABASE_URL)throw Error('Workflow storage must be configured.');
const sql=neon(process.env.DATABASE_URL);
const inserted=await sql.transaction(newsBriefingWorkflows.map(w=>sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id`));
const rows=await sql`SELECT id,document FROM workflow_definitions WHERE id=ANY(${newsBriefingWorkflows.map(w=>w.id)}::text[])`;
if(rows.length!==4||rows.some(r=>{const expected=newsBriefingWorkflows.find(w=>w.id===r.id);return r.document.control!==expected.control||r.document.steps.length!==expected.steps.length||r.document.steps.some((s,i)=>Object.keys(expected.steps[i]).some(k=>s[k]!==expected.steps[i][k]));}))throw Error('Stored definitions differ; inspect without overwriting.');
console.log(JSON.stringify({inserted:inserted.flat().map(r=>r.id),verified:rows.map(r=>r.id),runsStarted:0,grantsChanged:0}));
