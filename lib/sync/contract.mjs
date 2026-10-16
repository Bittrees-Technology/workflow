import {sourceRecord} from '../../shared/workflow-sync/contract.mjs';
import {validProjectId} from '../sites.mjs';
export {sourceRecord};
export function normalizeSource(project,raw,context,now=new Date()){
 if(!validProjectId(project))throw Error('Unregistered workflow source');
 const value=sourceRecord.parse(raw);
 if(value.definition.site!==project)throw Error('Source cannot publish another project');
 if(value.visibility==='owner'&&!value.owners.some(owner=>context.subjects.includes(owner)))return null;
 return {...value.definition,id:`source:${project}:${value.sourceId}`,status:value.status,revision:value.revision,updatedAt:value.updatedAt,
  sourceSync:{project,sourceId:value.sourceId,visibility:value.visibility,checkedAt:now.toISOString(),lastSeenAt:value.lastSeenAt||null},
  evidence:'Current process metadata from its source application. Private content and source execution permissions remain at the source.'};
}
