import {randomBytes} from 'node:crypto';
// A review draft preserves the current authority. App setup must not appoint
// an administrator, recreate revoked grants, or renew an expired policy.
export function buildBootstrapPolicy(head,workflows=[],now=Date.now()){
 if(!head?.document||!head.digest||!Number.isInteger(Number(head.revision)))throw Error('Current approved Roles policy required');
 if(!Number.isFinite(Date.parse(head.document.expiresAt))||Date.parse(head.document.expiresAt)<=now)throw Error('Expired policy requires controller renewal through Roles and TLD');
 return {...structuredClone(head.document),revision:Number(head.revision)+1,previousDigest:head.digest,issuedAt:new Date(now).toISOString(),nonce:randomBytes(32).toString('hex')};
}
