import type { Db } from '@paperclipai/db';
import { describe, expect, it, vi } from 'vitest';
import type { createDeliveryWorkCoordinator } from '../services/delivery-work-coordinator.js';
import type { SkillSourceContext } from '../services/skill-sources.js';

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), admit: vi.fn() }));
vi.mock('../services/skill-sources.js', () => ({ skillSourceService: () => ({ refresh: mocks.refresh }) }));
vi.mock('../services/skill-source-import-queue.js', () => ({ admitDeferredSkillImports: mocks.admit }));

import { skillSourceSyncService } from '../services/skill-source-sync.js';

function fixture(count: number, recoverSetup = false) {
  mocks.admit.mockReset().mockResolvedValue(undefined);
  const rows = Array.from({ length: count }, (_, index) => ({ id: String(index), companyId: 'company', refreshLocalTrusted: !recoverSetup }));
  const failure = new Error('database unavailable');
  const selections: unknown[] = [[{ id: 'company' }], [], rows, failure];
  const db = {
    select: vi.fn(() => {
      const selected = selections.shift();
      return { from: () => ({ where: () => ({
        then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
          (selected instanceof Error ? Promise.reject(selected) : Promise.resolve(selected)).then(resolve, reject),
        orderBy: () => ({ limit: () => Promise.resolve(selected) }),
      }) }) };
    }),
    update: vi.fn(() => ({ set: () => ({ where: () => Promise.reject(failure) }) })),
    execute: vi.fn().mockResolvedValue([{ next_at: null }]),
  } as unknown as Db;
  const context = { actor: { type: 'system' }, authorize: async () => {} } as SkillSourceContext;
  const worker = skillSourceSyncService(db, { context: async () => context });
  let task!: Parameters<ReturnType<typeof createDeliveryWorkCoordinator>['register']>[1];
  const wake = vi.fn();
  worker.start({ register: (_queue, value) => {
    task = value;
    return { wake, ready: Promise.resolve(), stop: async () => {} };
  } });
  return { worker, task, wake, failure };
}

describe('skill source sync lifecycle', () => {
  it('keeps coordinator dispatch independent of a direct tick and waits for all tick work after failure', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    mocks.refresh.mockImplementation((_company, id) => id === '0' ? Promise.reject(new Error('read failed')) : held);
    const { worker, task, failure } = fixture(5);
    let settled = false;
    const tick = worker.tick().then(() => { settled = true; }, error => { settled = true; return error; });
    try {
      await task.run(new AbortController().signal);
      await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(5));
      expect(settled).toBe(false);
      release();
      expect(await tick).toBe(failure);
    } finally {
      release();
      await tick;
      await worker.stop();
    }
  });

  it('wakes and rejects coordinator reconciliation for an unrecorded refresh failure', async () => {
    mocks.refresh.mockReset().mockRejectedValue(new Error('read failed'));
    const { worker, task, wake, failure } = fixture(1);
    try {
      await task.run(new AbortController().signal);
      await vi.waitFor(() => expect(wake).toHaveBeenCalled());
      await expect(task.run(new AbortController().signal)).rejects.toBe(failure);
    } finally {
      await worker.stop();
    }
  });

  it('drains refreshes when shutdown joins a dispatch that rejects', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    mocks.refresh.mockReset().mockReturnValue(held);
    const { worker, task } = fixture(1);
    let rejectAdmission!: (error: Error) => void;
    mocks.admit.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectAdmission = reject; }));
    const failure = new Error('admission failed');
    const dispatch = task.run(new AbortController().signal).catch(error => error);
    await vi.waitFor(() => expect(rejectAdmission).toBeDefined());
    let stopped = false;
    const stop = worker.stop().then(() => { stopped = true; }, error => { stopped = true; return error; });
    try {
      rejectAdmission(failure);
      expect(await dispatch).toBe(failure);
      expect(stopped).toBe(false);
      release();
      expect(await stop).toBe(failure);
    } finally {
      release();
      await dispatch;
      await stop;
    }
  });

  it('reports setup recovery failures through coordinator reconciliation', async () => {
    mocks.refresh.mockReset();
    const { worker, task, wake, failure } = fixture(1, true);
    try {
      await task.run(new AbortController().signal);
      await vi.waitFor(() => expect(wake).toHaveBeenCalled());
      await expect(task.run(new AbortController().signal)).rejects.toBe(failure);
      expect(mocks.refresh).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
  });
});
