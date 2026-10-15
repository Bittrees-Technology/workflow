import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {resolve} from 'node:path';
test('Roles and Workflow use the same visibility contract',{skip:!process.env.ROLES_REPO},()=>{assert.equal(readFileSync(new URL('../lib/access.mjs',import.meta.url),'utf8'),readFileSync(resolve(process.env.ROLES_REPO,'lib/workflow-access.mjs'),'utf8'));});
