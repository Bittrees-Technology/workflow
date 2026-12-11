import {z} from 'zod';

const uuid=z.uuid(),revision=z.int().positive();
const https=z.url({protocol:/^https$/}).max(2048).refine(value=>{
 try{const url=new URL(value);return !url.username&&!url.password;}catch{return false;}
});
const kinds=new Set(['task','index-correction','agent-task','research-contribution']);
const forbidden=new Set(['__proto__','prototype','constructor']);
const text=value=>value.isWellFormed()&&!value.includes('\0');

// Validate without coercion, normalization, getters or toJSON calls. These bounds
// also prevent JSONB-incompatible strings and unbounded opaque metadata trees.
function safeJson(value){
 let nodes=0;const seen=new Set();
 function visit(v,depth){
  if(++nodes>512||depth>8)return false;
  if(v===null||typeof v==='boolean')return true;
  if(typeof v==='number')return Number.isFinite(v);
  if(typeof v==='string')return v.length<=4096&&text(v);
  if(typeof v!=='object'||seen.has(v)||Object.getOwnPropertySymbols(v).length)return false;
  seen.add(v);
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);
  if(proto!==(array?Array.prototype:Object.prototype))return false;
  const descriptors=Object.getOwnPropertyDescriptors(v),keys=Object.keys(descriptors);
  if(array){
   if(v.length>128||keys.length!==v.length+1)return false;
   for(let i=0;i<v.length;i++){
    const d=descriptors[i];if(!d||!d.enumerable||!Object.hasOwn(d,'value')||!visit(d.value,depth+1))return false;
   }
  }else{
   if(keys.length>64)return false;
   for(const key of keys){
    const d=descriptors[key];
    if(!key.length||key.length>128||!text(key)||forbidden.has(key)||!d.enumerable||!Object.hasOwn(d,'value')||!visit(d.value,depth+1))return false;
   }
  }
  return true;
 }
 try{return visit(value,0)&&Buffer.byteLength(JSON.stringify(value))<=16384;}catch{return false;}
}
const known=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('task'),id:uuid,revision,projectId:uuid}),
 z.strictObject({kind:z.literal('index-correction'),id:uuid,siteId:z.string().regex(/^[a-z0-9-]{1,80}$/),pageUrl:https,contentRevision:z.string().regex(/^[a-f0-9]{64}$/),sourceUrl:https}),
 z.strictObject({kind:z.literal('agent-task'),id:uuid,projectId:uuid,sourceUrl:https}),
 z.strictObject({kind:z.literal('research-contribution'),id:uuid,publicationId:uuid}),
]);
// A malformed known kind must never fall back to an opaque unknown shape.
const unknown=z.custom(value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 typeof value.kind==='string'&&value.kind.length<=128&&value.kind.trim().length>0&&!kinds.has(value.kind),
 {message:'Unknown source reference requires a bounded nonempty kind.'});
export const sourceRef=z.custom(safeJson,{message:'Source reference must be bounded safe JSON metadata.'}).pipe(z.union([known,unknown]));
