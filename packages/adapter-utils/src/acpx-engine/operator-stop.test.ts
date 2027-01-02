import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import type { AdapterExecutionContext } from '../types.js';
import { createAcpxEngineExecutor } from './execute.js';
import { managedAiHomeEnvironment } from '../managed-ai-runtime-env.js';
import { sessionCodec } from './session-codec.js';
const fixture = fileURLToPath(new URL('../../../../scripts/mcp-fixtures/servers/acp-stop-agent.mjs', import.meta.url));
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function setup(tool?: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperclip-acp-stop-'));
  roots.push(root);
  const abort = new AbortController();
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const ctx = {
    runId: 'stop-test', agent: { id: 'agent', companyId: 'company' }, runtime: {},
    config: { agent: 'custom', agentCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}`, mode: 'persistent',
      stateDir: path.join(root, 'state'), cwd: root, graceSec: 5,
      env: { PAPERCLIP_STOP_FIXTURE_ROOT: root, ...(tool ? { PAPERCLIP_STOP_FIXTURE_TOOL: tool } : {}) } },
    context: {}, signal: abort.signal,
    onLog: async (_stream: string, text: string) => { await fs.appendFile(path.join(root, 'logs'), text); if (text.includes('Waiting for Stop.')) ready(); },
  } as unknown as AdapterExecutionContext;
  return { root, ctx, abort, started, execute: createAcpxEngineExecutor() };
}
it('stops an actual ACP process and resumes its established session with the new request', async () => {
  const { root, ctx, abort, started, execute } = await setup('read');
  ctx.authToken = 'first-run-test-token';
  const running = execute(ctx);
  await started;
  abort.abort(new Error('Operator Stop'));
  const result = await running;
  expect(result.resultJson?.executionCancellation).toMatchObject({ state: 'acknowledged', forced: false });
  expect(result.executionRecovery).toMatchObject({ kind: 'interrupted', sessionPreserved: true });
  const params = sessionCodec.serialize(result.sessionParams ?? null);
  expect(params?.interruptedCheckpoint).toBe(true);
  const next = await execute({ ...ctx, runId: 'follow-up', authToken: 'follow-up-test-token', signal: undefined, context: { prompt: 'List recent Drive files' },
    runtime: { ...ctx.runtime, sessionParams: params } });
  expect(next.exitCode, JSON.stringify(next)).toBe(0);
  const prompts = (await fs.readFile(path.join(root, 'prompts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(prompts).toHaveLength(2);
  expect(prompts[1].sessionId).toBe(prompts[0].sessionId);
  const launches = (await fs.readFile(path.join(root, 'run-env'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(launches.map(launch => launch.runId)).toEqual(['stop-test', 'follow-up']);
  expect(launches[1].tokenHash).toBe(createHash('sha256').update('follow-up-test-token').digest('hex'));
}, 15000);
it('continues after an interrupted write without replaying that write', async () => {
  const { root, ctx, abort, started, execute } = await setup('write');
  const running = execute(ctx);
  await started;
  await new Promise(resolve => setTimeout(resolve, 100));
  abort.abort();
  const result = await running;
  expect(result.resultJson?.executionCancellation).toMatchObject({ state: 'acknowledged' });
  expect(result.executionRecovery).toBeUndefined();
  const before = await fs.readFile(path.join(root, 'writes'), 'utf8');
  const next = await execute({ ...ctx, runId: 'follow-up', signal: undefined, context: { prompt: 'What happened?' },
    runtime: { ...ctx.runtime, sessionParams: sessionCodec.serialize(result.sessionParams ?? null) } });
  expect(next.exitCode, JSON.stringify(next)).toBe(0);
  expect(await fs.readFile(path.join(root, 'writes'), 'utf8')).toBe(before);
  expect((await fs.readFile(path.join(root, 'completed'), 'utf8')).trim()).toBe('follow-up');
}, 15000);
it('does not dispatch a provider when Stop precedes startup', async () => {
  const { root, ctx, abort, execute } = await setup();
  abort.abort(new Error('Stopped before startup'));
  expect(await execute(ctx)).toMatchObject({ errorCode: 'cancelled', executionRecovery: { kind: 'bootstrap', providerWorkStarted: false } });
  await expect(fs.access(path.join(root, 'prompts'))).rejects.toThrow();
});

async function setupManagedCodex(tool?: string, dropRollout = false) {
  const { root, ctx, abort, started, execute } = await setup(tool);
  const run = async (runId: string, sessionParams?: Record<string, unknown> | null, signal?: AbortSignal, executor = execute) => {
    const home = await fs.mkdtemp(path.join(root, 'credential-'));
    try {
      return await executor({
        ...ctx, runId, signal, runtime: {
          sessionId: null, sessionDisplayId: null, taskKey: null, sessionParams: sessionParams ?? null,
        },
        config: {
          ...ctx.config, agent: 'codex',
          managedAiConnection: { identity: 'fixture-connection', sessionIdentity: 'fixture-connection' },
          env: {
            ...(ctx.config.env as object), ...managedAiHomeEnvironment(home),
            PAPERCLIP_STOP_FIXTURE_CODEX_ROLLOUT: '1',
            ...(dropRollout ? { PAPERCLIP_STOP_FIXTURE_DROP_ROLLOUT: '1' } : {}),
          },
        },
      });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  };
  return { root, abort, started, run };
}

it.skipIf(process.platform === 'win32')('resumes the unchanged managed Codex rollout after ACP startup fails', async () => {
  const { root, run } = await setupManagedCodex();
  const seed = await run('codex-rollout-seed');
  expect(seed.exitCode).toBe(0);
  expect(seed.sessionId).toBeTruthy();
  const failedStartup = createAcpxEngineExecutor({
    createRuntime: () => { throw new Error('Fixture runtime startup failed'); },
  });
  const failed = await run('codex-rollout-failed-startup', seed.sessionParams, undefined, failedStartup);
  expect(failed).toMatchObject({ exitCode: 1, resultJson: { phase: 'create_runtime' } });
  expect(failed.clearSession).not.toBe(true);
  expect((await fs.readFile(path.join(root, 'prompts'), 'utf8')).trim().split('\n')).toHaveLength(1);

  const retry = await run('codex-rollout-retry-startup', seed.sessionParams);
  expect(retry.exitCode).toBe(0);
  expect(retry.sessionId).toBe(seed.sessionId);
  const loads = (await fs.readFile(path.join(root, 'loaded-rollouts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(loads).toEqual([{ runId: 'codex-rollout-retry-startup', content: 'seed history\n' }]);
}, 15000);

it.skipIf(process.platform === 'win32').each([
  ['preserved Stop', 'read', false, true],
  ['unsafe Stop', 'write', false, false],
  ['missing latest rollout', 'read', true, false],
] as const)('settles the managed Codex rollout after %s', async (_name, tool, dropRollout, preserved) => {
  const { root, abort, started, run } = await setupManagedCodex(tool, dropRollout);
  const seed = await run('codex-rollout-seed');
  expect(seed.exitCode).toBe(0);
  expect(seed.clearSession).not.toBe(true);
  const running = run('codex-rollout-stop', seed.sessionParams, abort.signal);
  await started;
  abort.abort(new Error('Operator Stop'));
  const stopped = await running;
  expect(stopped.resultJson?.executionCancellation).toMatchObject({ state: 'acknowledged', forced: false });
  expect(stopped.sessionId).toBe(seed.sessionId);
  if (preserved) {
    expect(stopped.executionRecovery).toMatchObject({ kind: 'interrupted', sessionPreserved: true });
    expect(stopped.sessionParams?.interruptedCheckpoint).toBe(true);
  } else {
    expect(stopped.executionRecovery).toBeUndefined();
    expect(stopped.clearSession).toBe(true);
    expect(stopped.sessionParams?.interruptedCheckpoint).toBeUndefined();
  }

  const followUp = await run('codex-rollout-follow-up', preserved ? stopped.sessionParams : seed.sessionParams);
  expect(followUp.exitCode).toBe(0);
  const loads = (await fs.readFile(path.join(root, 'loaded-rollouts'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  expect(loads.filter(load => load.runId === 'codex-rollout-stop')).toEqual([
    { runId: 'codex-rollout-stop', content: 'seed history\n' },
  ]);
  if (preserved) {
    expect(followUp.sessionId).toBe(seed.sessionId);
    expect(loads.filter(load => load.runId === 'codex-rollout-follow-up')).toEqual([
      { runId: 'codex-rollout-follow-up', content: 'seed history\ninterrupted history\n' },
    ]);
  } else {
    expect(followUp.sessionId).not.toBe(seed.sessionId);
    expect(loads.some(load => load.runId === 'codex-rollout-follow-up')).toBe(false);
    expect(followUp.resultJson?.sessionReset).toMatchObject({ code: 'acpx_managed_codex_history_unavailable' });
  }
}, 15000);

it.each(['missing session', 'changed configuration'])('starts a new turn when the interrupted session cannot resume: %s', async (change) => {
  const { root, ctx, abort, started, execute } = await setup();
  const running = execute(ctx);
  await started;
  abort.abort();
  const result = await running;
  expect(result.executionRecovery?.kind).toBe('interrupted');
  if (change === 'missing session') await fs.rm(path.join(root, 'session'));
  let next = await execute({ ...ctx, signal: undefined,
    config: change === 'changed configuration' ? { ...ctx.config, env: { ...(ctx.config.env as object), SETTING: 'changed' } } : ctx.config,
    runtime: { ...ctx.runtime, sessionParams: sessionCodec.serialize(result.sessionParams ?? null) },
  });
  if (change === 'missing session') {
    expect(next.clearSession, JSON.stringify(next)).toBe(true);
    next = await execute({ ...ctx, runId: 'fresh-follow-up', signal: undefined,
      runtime: { ...ctx.runtime, sessionParams: null } });
  }
  expect(next.exitCode, JSON.stringify(next)).toBe(0);
  expect((await fs.readFile(path.join(root, 'prompts'), 'utf8')).trim().split('\n')).toHaveLength(2);
}, 15000);

it('keeps the Stop deadline active after cancellation returns until provider exit', async () => {
  const { ctx, abort, started, execute } = await setup();
  ctx.config.graceSec = 1;
  ctx.config.env = { ...(ctx.config.env as object), PAPERCLIP_STOP_FIXTURE_HANG_ON_CLOSE: '1' };
  let providerPid: number | undefined;
  ctx.onSpawn = async ({ pid }) => { providerPid = pid; };
  const running = execute(ctx);
  await started;
  abort.abort();
  const result = await running;
  expect(result.resultJson?.executionCancellation).toMatchObject({ state: 'acknowledged', forced: true });
  expect(result.executionRecovery).toBeUndefined();
  expect(providerPid).toBeTypeOf('number');
  expect(() => process.kill(providerPid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
}, 10000);

it('starts a fresh persistent ACP session when sessionParams are cleared after reset', async () => {
  const { root, ctx, abort, started, execute } = await setup();
  const running = execute({ ...ctx, runId: 'before-reset' });
  await started;
  abort.abort(new Error('Operator Stop'));
  const first = await running;
  expect(first.resultJson?.executionCancellation).toMatchObject({ state: 'acknowledged' });

  const second = await execute({
    ...ctx,
    runId: 'after-reset',
    signal: undefined,
    context: { prompt: 'After reset' },
    runtime: { ...ctx.runtime, sessionParams: null },
  });
  expect(second.exitCode, JSON.stringify(second)).toBe(0);

  const prompts = (await fs.readFile(path.join(root, 'prompts'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  expect(prompts).toHaveLength(2);
  expect(prompts[1].sessionId).not.toBe(prompts[0].sessionId);
}, 15000);
