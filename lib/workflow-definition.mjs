import {z} from 'zod';

export const maxSteps=30;
const role=z.string().trim().min(1,'Enter a role.').max(60,'Use at most 60 characters per role.');
const execution=z.enum(['human','automated']);
const step=z.object({
 title:z.string().trim().min(2,'Use at least two characters for the step name.').max(120),
 role,
 description:z.string().trim().min(2,'Enter instructions of at least two characters.').max(600),
 mode:execution
}).strict();

// Shared by the registry builder and API. Source handoffs can describe mixed steps.
export const definition=z.object({
 name:z.string().trim().min(3,'Use at least three characters for the name.').max(120),
 description:z.string().trim().min(10,'Describe the workflow in at least ten characters.').max(1200),
 site:z.string().regex(/^[a-z][a-z0-9-]{0,62}$/,'Choose a source website.'),
 kind:execution,
 roles:z.array(role).min(1,'Enter a responsible role.').max(15,'Use at most 15 roles.'),
 control:z.enum(['hub','source']),
 adapter:z.enum(['roles-health','local-ai']).optional(),
 steps:z.array(step).min(1,'Add a step.').max(maxSteps,'Use at most 30 steps.')
}).strict().superRefine((v,ctx)=>{
 const issue=(path,message)=>ctx.addIssue({code:'custom',path,message});
 if(v.control==='source'){
  if(v.adapter)issue(['control'],'Source handoffs cannot use a hub adapter.');
  return;
 }
 if(v.kind==='human'&&v.adapter)issue(['kind'],'Human workflows cannot use an automated adapter.');
 if(v.kind==='automated'&&!v.adapter)issue(['adapter'],'Choose an adapter for automated steps.');
 if(v.adapter==='roles-health'&&v.steps.length!==1)issue(['steps'],'Roles health requires exactly one step. Remove extra steps or choose another adapter.');
 v.steps.forEach((s,i)=>{
  if(s.mode!==v.kind)issue(['steps',i,'mode'],'All steps in this hub workflow must be '+v.kind+'.');
 });
});
