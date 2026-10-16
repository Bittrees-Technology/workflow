import {z} from 'zod';
const count=z.number().int().min(0).max(10000);
export const progressSchema=z.object({fullyVerifiedPeople:count.optional(),verificationTarget:z.number().int().min(1).max(200).optional(),verificationCheckedAt:z.string().datetime().optional(),verificationAvailable:z.boolean().optional(),peopleSaved:count,target:z.number().int().min(1).max(200),datasetPeople:count.optional(),datasetTarget:z.number().int().min(1).max(200).optional(),crmPeople:count.optional(),pagesProcessed:count,queued:count,failures:count,skipped:count,measuredAt:z.string().datetime(),crmCheckedAt:z.string().datetime().optional()}).strict();
const definition=z.object({progress:progressSchema.optional(),name:z.string().trim().min(3).max(120),description:z.string().trim().min(10).max(1200),site:z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),kind:z.enum(['automated','human']),roles:z.array(z.string().trim().min(1).max(60)).min(1).max(15),control:z.literal('source'),steps:z.array(z.object({title:z.string().trim().min(2).max(120),role:z.string().trim().min(1).max(60),description:z.string().trim().min(2).max(600),mode:z.enum(['human','automated'])}).strict()).min(1).max(30)}).strict();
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
 if(v.definition.progress&&v.visibility!=='owner')ctx.addIssue({code:'custom',message:'Run progress must remain private to its owner.'});
 if(v.definition.control!=='source')ctx.addIssue({code:'custom',message:'Source controls are required.'});
 if(v.visibility==='owner'&&!v.owners.length)ctx.addIssue({code:'custom',message:'Private processes require a verified owner.'});
 if(v.visibility==='project'&&v.owners.length)ctx.addIssue({code:'custom',message:'Project metadata must not include private owners.'});
});
