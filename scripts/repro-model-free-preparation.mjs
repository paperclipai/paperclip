// Reproducer only: does not implement a preparation-only runtime.
// Node 24+; node scripts/repro-model-free-preparation.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
const dir = new URL('../server/src/services/', import.meta.url);
const source = (path) => fs.readFileSync(new URL(path, dir), 'utf8');
const heartbeat = source('heartbeat.ts');
const queue = source('heartbeat/queue.ts');
// A synthetic non-secret restore control, never the calling process environment.
const controls = { PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS: '1' };
const pure = heartbeat.slice(heartbeat.indexOf('function isTruthyRuntimeEnvValue('),heartbeat.indexOf('export function heartbeatService('));
const js = stripTypeScriptTypes(pure.replace('export function','function'));
const context = vm.createContext({readTaskDrain:()=>null});
vm.runInContext(js,context);
const results=[];
const resolve=(env,overrides={})=>JSON.parse(JSON.stringify(context.resolveHeartbeatSchedulingSuppression(env,overrides)));
assert.deepEqual(resolve(controls),{suppressed:true,reason:'database_restore_in_progress'});
results.push({case:'installed_restore_control_suppresses',pass:true});
assert.deepEqual(resolve(controls,{allowWorktreeRunExecution:true}),{suppressed:true,reason:'database_restore_in_progress'});
results.push({case:'worktree_override_does_not_bypass_restore',pass:true});
// Execute the installed queue admission block verbatim with dependency spies.
const start=queue.indexOf('    const schedulingSuppression = await getSchedulingSuppression();',queue.indexOf('async function wakeup('));
assert.ok(start>=0,'stock wakeup admission block not found');
const end=queue.indexOf('    const worktreeExecutionCutoff =',start);
assert.ok(end>start);
const admission=queue.slice(start,end);
const skipped=[];
const wake=vm.runInNewContext('(async()=>{'+admission+';throw new Error("unexpected admission");})',{
  getSchedulingSuppression:async()=>resolve(controls),
  writeSkippedHeartbeatRequest:async(...args)=>skipped.push(args),
});
assert.equal(await wake(),null);
assert.deepEqual(JSON.parse(JSON.stringify(skipped)),[['heartbeat.scheduling_suppressed',{reason:'database_restore_in_progress'}]]);
results.push({case:'stock_wakeup_returns_null_before_run_creation',pass:true,observation:skipped});
// Execute the installed executeRunAttempt suppression prefix verbatim.
const execStart=heartbeat.indexOf('    const attemptStartedAtMs = Date.now();',heartbeat.indexOf('  async function executeRunAttempt('));
const execEnd=heartbeat.indexOf('    let legacyAdapterEntered = false;',execStart);
assert.ok(execStart>=0&&execEnd>execStart);
const executeSource=stripTypeScriptTypes('(async(runId,runOptions)=>{'+heartbeat.slice(execStart,execEnd)+';throw new Error("unexpected preparation");})');
for(const options of [{},{nativeLeaseOwner:'synthetic-only'},{portablePreparationLeaseId:'synthetic-only'},{nativeRestartRecovery:{synthetic:true}}]){
  const released=[];
  const execute=vm.runInNewContext(executeSource,{
    getSchedulingSuppression:async()=>resolve(controls),
    releaseRunClaimedJustBeforeSuppression:async id=>released.push(id),
    logger:{error:()=>assert.fail('unexpected release failure')},
  });
  assert.equal(await execute('synthetic-not-a-live-run',options),undefined);
  assert.deepEqual(released,['synthetic-not-a-live-run']);
}
results.push({case:'stock_execute_prefix_releases_claim_before_preparation_for_all_entry_options',pass:true});
const report={scope:'Isolated execution of exact installed suppression resolver and admission prefixes; dependency spies, no database, token, adapter, provider, or live heartbeat. Not live authorization or QA acceptance.',results};

console.log(JSON.stringify(report,null,2));
