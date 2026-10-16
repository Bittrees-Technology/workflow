import {z} from 'zod';
import {definition} from '../model.mjs';
import {validProjectId} from '../sites.mjs';
const identity=z.string().max(254).refine(v=>/^0x[a-f0-9]{40}$/.test(v)||/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v));
// Only process metadata crosses this boundary. No source URLs, credentials,
// instructions, task payloads or authority fields are accepted.
export const sourceRecord=z.object({
 sourceId:z.string().min(1).max(180).regex(/^[a-zA-Z0-9_.:-]+$/),
 definition,
 status:z.enum(['active','paused','removed']),
 revision:z.number().int().positive().safe(),
 updatedAt:z.string().datetime({offset:true}).nullable(),
 visibility:z.enum(['project','owner']),
 owners:z.array(identity).max(100),
 lastSeenAt:z.string().datetime({offset:true}).nullable().optional(),
}).strict().superRefine((v,ctx)=>{
 if(v.definition.control!=='source')ctx.addIssue({code:'custom',message:'Source controls are required.'});
 if(v.visibility==='owner'&&!v.owners.length)ctx.addIssue({code:'custom',message:'Private processes require a verified owner.'});
 if(v.visibility==='project'&&v.owners.length)ctx.addIssue({code:'custom',message:'Project metadata must not include private owners.'});
});
export function normalizeSource(project,raw,context,now=new Date()){
 if(!validProjectId(project))throw Error('Unregistered workflow source');
 const value=sourceRecord.parse(raw);
 if(value.definition.site!==project)throw Error('Source cannot publish another project');
 if(value.visibility==='owner'&&!value.owners.some(owner=>context.subjects.includes(owner)))return null;
 return {...value.definition,id:`source:${project}:${value.sourceId}`,status:value.status,revision:value.revision,updatedAt:value.updatedAt,
  sourceSync:{project,sourceId:value.sourceId,visibility:value.visibility,checkedAt:now.toISOString(),lastSeenAt:value.lastSeenAt||null},
  evidence:'Current process metadata from its source application. Private content and source execution permissions remain at the source.'};
}
