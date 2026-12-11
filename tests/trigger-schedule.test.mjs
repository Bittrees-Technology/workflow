import test from 'node:test';
import assert from 'node:assert/strict';
import {scheduleWindow,stableTriggerId} from '../lib/trigger-schedule.mjs';

test('interval occurrences are anchored, coalesce missed intervals and keep exact timezone',()=>{
 const spec={type:'interval',everyMs:60000,anchor:'2026-12-11T00:00:00.000Z',timezone:'Europe/Lisbon'};
 const t=Date.parse(spec.anchor),window=scheduleWindow(spec,t+17*60000+1234);
 assert.deepEqual(window,{latest:{at:t+17*60000,key:'elapsed:17'},next:t+18*60000});
 assert.equal(scheduleWindow(spec,t-1).latest,null);
 assert.equal(stableTriggerId('occurrence',{spec,slot:window.latest.key}),stableTriggerId('occurrence',{slot:'elapsed:17',spec}));
 assert.throws(()=>scheduleWindow({...spec,timezone:'Not/AZone'},t));
});
test('daily/weekly cron uses civil timezone and coalesces missed slots',()=>{
 const spec={type:'cron',expression:'30 9 * * 1-5',anchor:'2026-12-01T00:00:00.000Z',timezone:'Europe/Lisbon'};
 const w=scheduleWindow(spec,Date.parse('2026-12-13T20:00:00Z'));
 assert.equal(w.latest.key,'civil:2026-12-11T09:30');assert.equal(new Date(w.next).toISOString(),'2026-12-14T09:30:00.000Z');
 for(const expression of ['* * 1 * *','* * * 2 *','60 * * * *','0 25 * * *','0 1 * * 7','@daily','0 9 * * */0'])assert.throws(()=>scheduleWindow({...spec,expression},Date.now()));
});
test('DST fallback has one civil identity and spring gaps skip without guessing',()=>{
 const spec={type:'cron',expression:'30 1 * * *',anchor:'2026-10-01T00:00:00.000Z',timezone:'Europe/Lisbon'};
 const first=scheduleWindow(spec,Date.parse('2026-10-25T00:35:00Z')),second=scheduleWindow(spec,Date.parse('2026-10-25T01:35:00Z'));
 assert.equal(first.latest.key,second.latest.key);assert.equal(new Date(first.next).toISOString(),'2026-10-26T01:30:00.000Z');
 const spring=scheduleWindow({...spec,anchor:'2026-03-01T00:00:00.000Z'},Date.parse('2026-03-29T02:00:00Z'));
 assert.equal(spring.latest.key,'civil:2026-03-28T01:30');assert.equal(new Date(spring.next).toISOString(),'2026-03-30T00:30:00.000Z');
});
