import {sites} from './sites.mjs';
import {roleResource,projectResource} from './access.mjs';
const slug=value=>value.trim().toLowerCase().replace(/[^a-z0-9]+/g,'.').replace(/^\.|\.$/g,'');
export function workflowRoleDefinitions(workflows){
 return [
 {id:'workflow.administrator',scope:'workflow',actions:['workflow.manage','workflow.execute','workflow.read'],authentication:'wallet'},
 {id:'bittrees.partner',scope:'workflow',actions:['workflow.ecosystem.read','workflow.roles.read'],authentication:'verified-identity'},
 ...sites.map(site=>({id:`workflow.project.${site}.administrator`,scope:'workflow',actions:['workflow.project.read','workflow.project.manage','workflow.roles.read'],authentication:'verified-identity'})),
 ...[...new Set(workflows.flatMap(w=>w.roles.map(role=>JSON.stringify([w.site,role]))))].map(key=>{const [site,role]=JSON.parse(key);return {id:`workflow.role.${site}.${slug(role)}`,scope:'workflow',actions:['workflow.role.read'],authentication:'verified-identity'};})
 ];
}
export const roleGrantResource=(site,role)=>roleResource(site,role);
export const projectGrantResource=projectResource;
