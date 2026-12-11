// Metadata is written only by reviewed typed ports. No dependency on migration
// 008 tables in ordinary workers; dormant releases keep legacy execution intact.
export const phase4DeviceGuard=`AND (NOT (r.document ? 'phase4') OR (
 r.document->'phase4'->>'owner'=$1 AND r.document->'phase4'->>'connectionId'=$4::text
 AND r.document->'phase4'->>'principal'=$5 AND r.document->'phase4'->>'tenant'=$8
 AND r.document->'phase4'->>'workspace'=$9
 AND (r.document->'phase4'->>'workflowRevision')::int=w.revision
 AND (r.document->'phase4'->>'expiresAt')::timestamptz>clock_timestamp()
 AND (r.document->'phase4'->>'deadlineAt')::timestamptz>clock_timestamp()
))`;
export const phase4Deadline=`(r.document->'phase4'->>'deadlineAt')::timestamptz`;
