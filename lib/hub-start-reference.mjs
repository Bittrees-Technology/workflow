import {keccak256,stringToHex} from 'viem/utils';

// Correlation only. The server reconstructs this from authenticated and
// persisted values. Neither the digest nor the operation UUID grants access.
const digest=fields=>keccak256(stringToHex(JSON.stringify(fields)));
export const tabKey=(actor,id)=>'workflow.hub.v1.'+digest([actor,id]);
export const startBinding=(actor,w,operationId,connectionId)=>
 digest(['workflow.hub.v1',actor,w.id,w.revision,w.adapter??null,operationId,connectionId??null]);
