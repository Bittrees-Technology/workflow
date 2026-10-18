import {z} from 'zod';
import {sites} from './sites.mjs';
export const fail=(message,status=400)=>Object.assign(Error(message),{status});
export const definition=z.object({name:z.string().trim().min(3).max(120),description:z.string().trim().min(10).max(1200),site:z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),kind:z.enum(['automated','human']),roles:z.array(z.string().trim().min(1).max(60)).min(1).max(15),control:z.enum(['hub','source']),adapter:z.enum(['roles-health','local-ai']).optional(),steps:z.array(z.object({title:z.string().trim().min(2).max(120),role:z.string().trim().min(1).max(60),description:z.string().trim().min(2).max(600),mode:z.enum(['human','automated'])}).strict()).min(1).max(30)}).strict().superRefine((v,ctx)=>{if(v.control==='hub'&&v.kind==='automated'&&(!['roles-health','local-ai'].includes(v.adapter)||(v.adapter==='roles-health'&&v.steps.length!==1)||v.steps.some(s=>s.mode!=='automated')))ctx.addIssue({code:'custom',message:'Choose Roles health or local AI with automated steps.'});if(v.control==='hub'&&v.kind==='human'&&v.steps.some(s=>s.mode!=='human'))ctx.addIssue({code:'custom',message:'Human-managed hub steps must be human steps.'});if(v.control==='source'&&v.adapter)ctx.addIssue({code:'custom',message:'Source workflows do not use a hub adapter.'});});
export function advance(run,index,note){
 if(run.status!=='running')throw fail('This run is not active.',409);
 if(!Number.isInteger(index)||index<0||index>=run.steps.length)throw fail('Choose a valid step.');
 const next=run.steps.findIndex(s=>s.status!=='completed');
 if(index!==next)throw fail('Complete the preceding steps first.',409);
 if(run.steps[index].mode!=='human')throw fail('Automated steps require a service result.',409);
 if(typeof note!=='string'||note.trim().length<3||note.length>2000)throw fail('Add a completion note or evidence link.');
 const copy=structuredClone(run);copy.steps[index]={...copy.steps[index],status:'completed',note:note.trim(),completedAt:new Date().toISOString()};
 if(copy.steps.every(s=>s.status==='completed'))copy.status='completed';return copy;
}
export {decision,admin,allowed} from './access.mjs';
