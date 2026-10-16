import {cp,mkdir,realpath} from 'node:fs/promises';import {resolve,join} from 'node:path';import {fileURLToPath} from 'node:url';
const destination=process.argv[2];if(!destination)throw Error('Usage: node scripts/sync-workflow-sdk.mjs /absolute/app/checkout');
const app=await realpath(resolve(destination));if(app.split('/').includes('sources'))throw Error('Synced reference sources are read-only');
const source=fileURLToPath(new URL('../shared/workflow-sync/',import.meta.url)),target=join(app,'shared/workflow-sync');if(resolve(source)===resolve(target))throw Error('Choose another application checkout');
await mkdir(join(app,'shared'),{recursive:true});await cp(source,target,{recursive:true});console.log('Canonical server workflow SDK copied. Enroll the source once and register native workflow changes in the existing authorized transaction.');
