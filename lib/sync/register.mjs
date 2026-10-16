import {sourceRecord} from './contract.mjs';
// Future source apps call this in their own authorized create/update/pause/remove
// transaction. Use a strictly increasing source revision and a removed tombstone.
// Authentication, ownership and execution authority are checked by the source.
export async function registerSourceWorkflow(sql,raw){
 const w=sourceRecord.parse(raw);
 return sql.query(`INSERT INTO workflow_sync.definitions(id,document,status,revision,visibility,owners)
 VALUES($1,$2::jsonb,$3,$4,$5,$6::text[])
 ON CONFLICT(id) DO UPDATE SET document=excluded.document,status=excluded.status,
 revision=excluded.revision,visibility=excluded.visibility,owners=excluded.owners,updated_at=now()
 WHERE workflow_sync.definitions.revision<excluded.revision RETURNING id,revision`,
 [w.sourceId,JSON.stringify(w.definition),w.status,w.revision,w.visibility,w.owners]);
}
