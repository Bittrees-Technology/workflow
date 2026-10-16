import {readFile,mkdir,writeFile} from 'node:fs/promises';
const root=new URL('../',import.meta.url);
const text=await readFile(new URL('bittrees.tools.json',root),'utf8');
const manifest=JSON.parse(text);
if(manifest.schema!=='bittrees.app-tools.v1'||manifest.version!==1||manifest.canonicalDiscovery!=='https://mcp.bittrees.org/mcp')throw Error('Invalid public tool manifest');
await mkdir(new URL('public/.well-known/',root),{recursive:true});
await writeFile(new URL('public/.well-known/bittrees-tools.json',root),JSON.stringify(manifest,null,2)+'\n');
