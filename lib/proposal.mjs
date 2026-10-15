import {catalog} from './catalog.mjs';import {buildBootstrapPolicy} from './bootstrap-policy.mjs';
export {REQUESTED_ADMIN} from './bootstrap-policy.mjs';
export const workflowProposal=(head,now=Date.now())=>buildBootstrapPolicy(head,catalog,now);
