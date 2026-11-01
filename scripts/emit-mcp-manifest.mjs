import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {runtimeBindingMetadata} from './runtime-binding-metadata.mjs';
const root=new URL('../',import.meta.url);
const text=await readFile(new URL('bittrees.tools.json',root),'utf8');
const manifest=JSON.parse(text);
if(manifest.schema!=='bittrees.app-tools.v1'||manifest.version!==1||manifest.canonicalDiscovery!=='https://mcp.bittrees.org/mcp')throw Error('Invalid public tool manifest');
await mkdir(new URL('public/.well-known/',root),{recursive:true});
await writeFile(new URL('public/.well-known/bittrees-tools.json',root),JSON.stringify(manifest,null,2)+'\n');
if(process.env.VERCEL_ENV==='production'&&process.env.WORKFLOW_RUNTIME_PREFLIGHT==='1')console.log('Bittrees private runtime binding: '+JSON.stringify(runtimeBindingMetadata(process.env)));
