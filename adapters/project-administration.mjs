import {ecosystemAccess} from './ecosystem-client.mjs';
// The caller supplies the identity from its verified server session. Email links
// never substitute for the appointed wallet. The signed decision is checked by
// ecosystemAccess, then rechecked for freshness by the canonical access helper.
export async function readProjectAdministration(identity,{access=ecosystemAccess}={}){
 if(!/^0x[a-f0-9]{40}$/.test(identity||''))return null;
 return access('workflow',[identity],{authenticatedWallet:identity});
}
