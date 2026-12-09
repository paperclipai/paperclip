import type { Db } from '@paperclipai/db';
import { describe, expect, it, vi } from 'vitest';
import type { createDeliveryWorkCoordinator } from '../services/delivery-work-coordinator.js';
import type { SkillSourceContext } from '../services/skill-sources.js';

const mocks = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('../services/skill-sources.js', () => ({ skillSourceService: () => ({ refresh: mocks.refresh }) }));
vi.mock('../services/skill-source-import-queue.js', () => ({ admitDeferredSkillImports: vi.fn().mockResolvedValue(undefined) }));

import { skillSourceSyncService } from '../services/skill-source-sync.js';

describe('direct tick overlapping coordinator skill sync', () => {
  it('waits for refresh results when joining a coordinator sweep', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    mocks.refresh.mockImplementation(() => held);
    const source = { id: 'source', companyId: 'company', refreshLocalTrusted: true };
    const selections = [[{ id: 'company' }], [], [source]];
    const db = {
      select: vi.fn(() => {
        const rows = selections.shift();
        return { from: () => ({ where: () => ({
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve),
          orderBy: () => ({ limit: () => Promise.resolve(rows) }),
        }) }) };
      }),
      execute: vi.fn().mockResolvedValue([{ next_at: null }]),
    } as unknown as Db;
    const context = { actor: { type: 'system' }, authorize: async () => {} } as SkillSourceContext;
    const worker = skillSourceSyncService(db, { context: async () => context });
    let task!: Parameters<ReturnType<typeof createDeliveryWorkCoordinator>['register']>[1];
    worker.start({ register: (_queue, value) => {
      task = value;
      return { wake: vi.fn(), ready: Promise.resolve(), stop: async () => {} };
    } });
    const coordinatorRun = task.run(new AbortController().signal);
    let tickSettled = false;
    const tick = worker.tick().then(result => { tickSettled = true; return result; });
    try {
      await coordinatorRun;
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      expect(tickSettled, 'direct tick must remain pending while its shared sweep refresh is held').toBe(false);
      release();
      expect(await tick).toEqual({ imported: 0, checked: 1 });
    } finally {
      release();
      await coordinatorRun;
      await tick;
      await worker.stop();
    }
  });
});
