import test from 'node:test';
import assert from 'node:assert/strict';
import {runPosition} from '../lib/work-board.mjs';
const now = Date.parse('2026-10-29T10:00:00Z');
const run = {status:'running',steps:[{mode:'automated',status:'pending'}]};
test('device leases drive activity; expired leases never imply active work', () => {
  const withJob = job => ({...run,deviceReceipts:[{step_index:0,state:'running',attempts:1,...job}]});
  assert.equal(runPosition(run,now).lane,'ready');
  assert.equal(runPosition(withJob({lease_until:'2026-10-29T10:01:00Z'}),now).lane,'running');
  assert.equal(runPosition(withJob({lease_until:'2026-10-29T09:59:00Z'}),now).lane,'ready');
  assert.equal(runPosition(withJob({lease_until:'2026-10-29T09:59:00Z',attempts:5}),now).lane,'blocked');
  assert.equal(runPosition(withJob({lease_until:'invalid'}),now).lane,'blocked');
});
test('human approval, cancellation and completion remain distinct', () => {
  assert.equal(runPosition({...run,steps:[{mode:'human',status:'pending'}]},now).lane,'review');
  assert.equal(runPosition({...run,status:'paused'},now).lane,'backlog');
  assert.equal(runPosition({...run,status:'cancelled'},now).lane,'archived');
  assert.equal(runPosition({...run,status:'completed'},now).lane,'blocked');
  assert.equal(runPosition({status:'completed',steps:[]},now).lane,'blocked');
  assert.equal(runPosition({status:'completed',steps:[{status:'completed'}]},now).lane,'done');
  assert.equal(runPosition({...run,status:'unknown'},now).lane,'blocked');
});
test('completed earlier jobs never move the next step to Done or In progress', () => {
  const r = {status:'running',steps:[{status:'completed',mode:'automated'},{status:'pending',mode:'automated'}],deviceReceipts:[{step_index:0,state:'completed',evidence:{output:'saved'}}]};
  assert.equal(runPosition(r,now).lane,'ready');
  assert.equal(runPosition(r,now).index,1);
});
