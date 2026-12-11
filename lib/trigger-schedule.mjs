import {createHash} from 'node:crypto';
import {z} from 'zod';
import {canonical} from './device-roles-proof.mjs';

const timezone=z.string().min(1).max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}});
export const scheduleSpec=z.discriminatedUnion('type',[
 z.object({type:z.literal('interval'),everyMs:z.number().int().min(60000).max(604800000),anchor:z.iso.datetime(),timezone}).strict(),
 z.object({type:z.literal('cron'),expression:z.string().min(9).max(120),anchor:z.iso.datetime(),timezone}).strict()
]);
export const stableTriggerId=(domain,value)=>{
 const h=createHash('sha256').update(domain+'\n'+canonical(value)).digest('hex');
 return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
};
function field(text,max){
 const result=new Set();
 for(const part of text.split(',')){
  const m=/^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(part);if(!m)throw Error('Unsupported cron field');
  const [lo,hi]=m[1]==='*'?[0,max]:m[1].split('-').map(Number);
  const end=hi??lo,step=m[2]===undefined?1:Number(m[2]);
  if(lo<0||end>max||lo>end||step<1||step>max+1)throw Error('Invalid cron range');
  for(let n=lo;n<=end;n+=step)result.add(n);
 }
 return result;
}
// Deliberately bounded five-field daily/weekly cron. Month/day-of-month filters
// need a separately reviewed calendar policy, rather than an unbounded scan.
export function parseCron(expression){
 const p=expression.trim().split(/\s+/);if(p.length!==5||p[2]!=='*'||p[3]!=='*')throw Error('Cron supports daily/weekly schedules only');
 return {minutes:field(p[0],59),hours:field(p[1],23),days:field(p[4],6)};
}
export function scheduleWindow(raw,now){
 const spec=scheduleSpec.parse(raw),anchor=Date.parse(spec.anchor);
 if(!Number.isSafeInteger(now)||anchor<0)throw Error('Invalid schedule clock');
 if(spec.type==='interval'){
  const index=Math.floor((now-anchor)/spec.everyMs);
  return {latest:index<0?null:{at:anchor+index*spec.everyMs,key:'elapsed:'+index},next:anchor+Math.max(0,index+1)*spec.everyMs};
 }
 const rule=parseCron(spec.expression),format=new Intl.DateTimeFormat('en-GB',{timeZone:spec.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',weekday:'short'});
 const slot=at=>{
  const p=Object.fromEntries(format.formatToParts(at).map(v=>[v.type,v.value]));
  if(!rule.minutes.has(Number(p.minute))||!rule.hours.has(Number(p.hour))||!rule.days.has(['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday)))return null;
  return {at,key:`civil:${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`};
 };
 let latest=null;const minute=Math.floor(now/60000)*60000;
 for(let i=0;i<=8*1440;i++){const at=minute-i*60000;if(at<anchor)break;const s=slot(at);if(s){latest=s;break;}}
 // Civil identity suppresses duplicate fall-back slots; missing spring slots skip.
 for(let i=1;i<=8*1440;i++){const at=minute+i*60000;if(at<anchor)continue;const s=slot(at);if(s&&(!latest||s.key>latest.key))return {latest,next:at};}
 throw Error('No bounded next cron occurrence');
}
