import {ecosystemAccess,ecosystemSubject} from './ecosystem-client.mjs';
// The caller supplies the identity from its verified server session. Email links
// never substitute for the appointed wallet. The signed decision is checked by
// ecosystemAccess, then rechecked for freshness by the canonical access helper.
export async function readProjectAdministration(identity,{access=ecosystemAccess,env=process.env}={}){
 if(/^0x[a-f0-9]{40}$/.test(identity||''))return access('workflow',[identity],{authenticatedWallet:identity,includeRoleMetadata:true});
 // Called only after server session verification. The email is attested for
 // metadata review; it can never substitute for an appointed Admin wallet.
 if(typeof identity!=='string'||identity!==identity.toLowerCase()||identity.length>254||!/^\S+@[^\s@]+\.[^\s@]+$/.test(identity)||!env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY)return null;
 const subject=ecosystemSubject('workflow','email',identity,env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY);
 return access('workflow',[subject],{authenticatedWallet:null,includeRoleMetadata:true,verifiedEmails:[{subject,email:identity}]});
}
