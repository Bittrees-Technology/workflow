import {neon} from '@neondatabase/serverless';
import {catalog} from '../lib/catalog.mjs';
if(!process.env.DATABASE_URL)throw Error('Workflow storage must be configured.');
const ids=['ai-roles-access-review','tld-policy-renewal'];
const definitions=ids.map(id=>catalog.find(w=>w.id===id));
if(definitions.some(w=>!w||w.control!=='source'||w.kind!=='human'||w.adapter))throw Error('Only the reviewed source-owned definitions may be registered.');
const sql=neon(process.env.DATABASE_URL);
const inserted=await sql.transaction(definitions.map(w=>sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id`));
console.log(JSON.stringify({inserted:inserted.flat().map(r=>r.id),existingDefinitions:'preserved',runsStarted:0,grantsChanged:0}));
