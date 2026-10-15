import test from 'node:test';
import assert from 'node:assert/strict';
import {newsBriefingWorkflows} from '../lib/news-briefings.mjs';
import {definition,advance} from '../lib/model.mjs';
test('briefing workflows use supported execution boundaries',()=>{
 for(const w of newsBriefingWorkflows){const {id,status,revision,evidence,...input}=w;assert.equal(definition.safeParse(input).success,true,JSON.stringify(definition.safeParse(input)));}
 assert.equal(newsBriefingWorkflows[0].control,'source');
 for(const w of newsBriefingWorkflows.slice(1)){assert.equal(w.control,'hub');assert.ok(w.steps.every(s=>s.mode==='human'));const run={status:'running',steps:w.steps.map(s=>({...s,status:'pending'}))};assert.throws(()=>advance(run,2,'Unreviewed generated instruction'),/preceding/);}
});
