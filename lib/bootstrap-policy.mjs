import {randomBytes,randomUUID} from 'node:crypto';
export const REQUESTED_ADMIN='0xe5350d96fc3161bf5c385843ec5ee24e8b465b2f';
export const PROJECTS=['roles','gov','research','capital','crm','autonote','news','insights','mercado','mcp','ai','tld','mail'];
const slug=value=>value.trim().toLowerCase().replace(/[^a-z0-9]+/g,'.').replace(/^\.|\.$/g,'');
export function buildBootstrapPolicy(head,workflows=[],now=Date.now()){
 const base=head.document?structuredClone(head.document):{version:1,audience:'https://roles.bittrees.org',chainId:1,scopes:[],roles:[],grants:[],suspensions:[]};
 const policy={...base,revision:Number(head.revision)+1,previousDigest:head.digest,issuedAt:new Date(now).toISOString(),expiresAt:head.document?.expiresAt&&Date.parse(head.document.expiresAt)>now?head.document.expiresAt:new Date(now+30*86400000).toISOString(),nonce:randomBytes(32).toString('hex')};
 for(const [id,domain] of [['workflow','workflow.bittrees.eth'],['partnership','bittrees.eth']])policy.scopes=policy.scopes.filter(s=>s.id!==id).concat({id,domain,mode:'roles-authoritative'});
 policy.partnership=base.partnership||{version:1,id:randomUUID(),rule:'strict-majority',initialPartners:[REQUESTED_ADMIN],projects:PROJECTS};
 const templates=[{id:'workflow.administrator',scope:'workflow',actions:['workflow.manage','workflow.execute','workflow.read'],authentication:'wallet'},{id:'bittrees.partner',scope:'workflow',actions:['workflow.ecosystem.read','workflow.roles.read'],authentication:'verified-identity'},...['bittrees.junior-partner','bittrees.associate'].map(id=>({id,scope:'partnership',actions:['membership.read'],authentication:'verified-identity'})),...PROJECTS.map(project=>({id:`workflow.project.${project}.administrator`,scope:'workflow',actions:['workflow.project.read','workflow.project.manage','workflow.roles.read'],authentication:'verified-identity'})),...[...new Set(workflows.flatMap(w=>(w.roles||[]).map(role=>JSON.stringify([w.site,role]))))].map(key=>{const [site,role]=JSON.parse(key);return {id:`workflow.role.${site}.${slug(role)}`,scope:'workflow',actions:['workflow.role.read'],authentication:'verified-identity'};})];
 const ids=new Set(policy.roles.map(r=>r.id));policy.roles=policy.roles.filter(r=>r.id!=='workflow.administrator').concat(templates.filter(r=>r.id==='workflow.administrator'||!ids.has(r.id)));
 policy.grants=policy.grants.filter(g=>g.id!=='workflow-raging-admin').concat({id:'workflow-raging-admin',principal:REQUESTED_ADMIN,role:'workflow.administrator',resources:['registry'],expiresAt:policy.expiresAt});
 return policy;
}
