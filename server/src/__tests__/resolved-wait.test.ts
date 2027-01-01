import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import {evaluateWait,parseWait,type WaitFacts} from '../services/resolved-wait.js';
const key=(result:ReturnType<typeof evaluateWait>)=>{if(!result.eligible)assert.fail(result.reason);return result.key;};
const now=Date.parse('2026-12-03T18:00:00Z');
const base=(): WaitFacts=>({waitUntil:null,stopped:false,activeExecution:false,pendingApproval:false,pendingHumanInput:false,pendingFinalization:false,unresolvedEffects:false,companyId:'hom',issueId:'waiter',ownerId:'owner',blockedEpoch:'version:7',status:'blocked',ownerInvokable:true,gatesVerified:true,waitComplete:true,blockers:[{id:'required',companyId:'hom',status:'cancelled',source:'native'}]});
test('done and cancelled dependencies qualify once for the same blocked episode',()=>{
 const f=base(); const a=evaluateWait(f,now);assert.equal(a.eligible,true);
 assert.equal(key(evaluateWait({...f,blockers:[...f.blockers,{...f.blockers[0]}]},now)),key(a));
 assert.equal(key(evaluateWait(f,now+60000)),key(a));
 const admitted=new Set();let wakes=0;for(let n=0;n<20;n++){const r=evaluateWait(f,now+n);if(!admitted.has(key(r))){admitted.add(key(r));wakes++;}}assert.equal(wakes,1);
});
test('a single unfinished or cross-company dependency prevents a wake',()=>{
 for(const b of [{id:'x',companyId:'hom',status:'blocked',source:'native' as const},{id:'x',companyId:'has',status:'done',source:'native' as const}])assert.equal(evaluateWait({...base(),blockers:[...base().blockers,b]},now).eligible,false);
});
test('elapsed time qualifies, future, ambiguous or invalid time cannot',()=>{
 for(const [value,expected] of [['2026-12-03T17:00:00Z',true],['2026-12-03T18:00:01Z',false],['yesterday',false],['2026-12-03Txx:00:00Z',false]] as const)assert.equal(evaluateWait({...base(),blockers:[],waitUntil:value},now).eligible,expected);
 assert.equal(evaluateWait({...base(),blockers:[{id:'x',companyId:'hom',status:'running',source:'native'}],waitUntil:'2026-12-03T17:00:00Z'},now).eligible,false);
});
test('approval, Stop, active work, unknown checks and uncertain effects are retained',()=>{
 for(const k of ['stopped','activeExecution','pendingApproval','pendingHumanInput','pendingFinalization','unresolvedEffects'])assert.equal(evaluateWait({...base(),[k]:true},now).eligible,false,k);
 for(const k of ['ownerInvokable','gatesVerified','waitComplete'])assert.equal(evaluateWait({...base(),[k]:false},now).eligible,false,k);
});
test('new owner or blocked episode changes key; time alone does not',()=>{
 const a=evaluateWait(base(),now);for(const f of [{...base(),ownerId:'replacement'},{...base(),blockedEpoch:'version:8'}])assert.notEqual(key(evaluateWait(f,now)),key(a));
});
test('malformed facts and impossible calendar dates fail closed',()=>{
 for(const facts of [null,{...base(),blockers:null},{...base(),blockers:[null]},{...base(),gatesVerified:'yes'},{...base(),waitComplete:'true'},{...base(),ownerInvokable:'true'}]) assert.equal(evaluateWait(facts as unknown as WaitFacts,now).eligible,false);
 assert.equal(evaluateWait(base(),NaN).eligible,false);
 for(const date of ['2026-02-30T17:00:00Z','2026-04-31T17:00:00+01:00']) assert.equal(evaluateWait({...base(),blockers:[],waitUntil:date},now).eligible,false);
 assert.equal(evaluateWait({...base(),blockers:[],waitUntil:'2024-02-29T17:00:00Z'},now).eligible,true);
});
test('an empty later blocker clause cannot borrow identifiers from an earlier clause',()=>{
 assert.equal(parseWait('Blocked by: HOM-1\nWait for: done').complete,false);
});
test('text-only dependencies and explicit UTC time parse; history and unresolved prose do not',()=>{
 assert.deepEqual(parseWait('Blocked by: HOM-1 and HOM-2'),{blockerIdentifiers:['HOM-1','HOM-2'],waitUntil:null,complete:true});
 assert.equal(parseWait('Wait until: 2026-12-03T17:00:00Z').complete,true);
 assert.equal(parseWait('Previously HOM-1 was done. Waiting for credentials.').complete,false);
 assert.equal(parseWait('Blocked by: HOM-1 and Security approval').complete,false);
});

test('all-done native sets stay on stock; done text-only waits use the new branch',()=>{
 const f:WaitFacts={...base(),blockers:[{id:'x',companyId:'hom',status:'done',source:'native'}]};
 assert.equal(evaluateWait(f,now).reason,'stock_native_done');
 assert.equal(evaluateWait({...f,waitUntil:'2026-12-03T17:00:00Z'},now).reason,'stock_native_done');
 assert.equal(evaluateWait({...f,blockers:[{...f.blockers[0],source:'text'}]},now).eligible,true);
});
