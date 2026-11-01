// HTTP queries use a transaction-local server deadline. A client abort alone
// does not prove that PostgreSQL stopped working, and pooled settings must not
// leak into another request. Keep the deadline and business query in one batch.
export const RUNTIME_SQL_LIMITS=Object.freeze({statementMs:10000,lockMs:1500});
export function boundedSql(raw){
 const run=query=>raw.transaction([
  raw`SELECT set_config('statement_timeout',${String(RUNTIME_SQL_LIMITS.statementMs)},true),set_config('lock_timeout',${String(RUNTIME_SQL_LIMITS.lockMs)},true)`,
  query
 ]).then(results=>results[1]);
 const sql=(parts,...values)=>run(raw(parts,...values));
 sql.query=(text,values=[])=>run(raw.query(text,values));
 return sql;
}
