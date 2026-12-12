export {definition} from './workflow-definition.mjs';
export const fail=(message,status=400)=>Object.assign(Error(message),{status});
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
