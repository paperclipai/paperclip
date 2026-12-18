import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { applyPendingMigrations, companies, companySkillSources, createDb } from '@paperclipai/db';
import { resolveExternalTestDatabaseUrl } from './helpers/external-test-database.js';
import { startEmbeddedPostgresTestDatabase, getEmbeddedPostgresTestSupport } from './helpers/embedded-postgres.js';
import { githubFixture } from './helpers/github-skills.js';
import { skillSourceSyncService } from '../services/skill-source-sync.js';
import { skillSourceService, type SkillSourceContext } from '../services/skill-sources.js';
import type { createDeliveryWorkCoordinator } from '../services/delivery-work-coordinator.js';
import { idleWorkSnapshot } from '../services/task-admission.js';

const externalUrl = resolveExternalTestDatabaseUrl('PAPERCLIP_PROJECT_SKILLS_TEST_DATABASE_URL');
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)('concurrent skill source sync', () => {
  let testDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const oldHome = process.env.PAPERCLIP_HOME;
  const md = (name: string) => `---\nname: ${name}\ndescription: Test workflow\n---\nFollow the workflow.\n`;
  const context: SkillSourceContext = { actor: { type: 'system' }, setup: { userId: null, localTrusted: true },
    read: () => githubFixture({}), authorize: async () => {}, audit: async () => {} };
  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else testDb = await startEmbeddedPostgresTestDatabase('paperclip-skill-sync-');
    db = createDb(externalUrl ?? testDb.connectionString, { maxConnections: 4 });
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'paperclip-skill-sync-home-'));
    process.env.PAPERCLIP_HOME = home;
  }, 30000);
  afterAll(async () => {
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    await db?.$client.end({ timeout: 1 });
    await testDb?.cleanup();
    if (home) await fs.rm(home, { recursive: true, force: true });
  });
  it('keeps checking due sources while another source scan is still running', async () => {
    const isolatedCompany = randomUUID();
    await db.insert(companies).values({ id: isolatedCompany, name: 'Concurrent checks', issuePrefix: 'CCK' });
    const initial = { ...context, read: () => githubFixture({ 'one/SKILL.md': md('one') }) };
    const service = skillSourceService(db);
    const slow = await service.create(isolatedCompany, { repositoryUrl: 'https://github.com/acme/skills', trackingRef: 'slow',
      commitSha: 'a'.repeat(40), selectedPaths: ['one/SKILL.md'] }, initial);
    const fast = await service.create(isolatedCompany, { repositoryUrl: 'https://github.com/acme/skills', trackingRef: 'fast',
      commitSha: 'a'.repeat(40), selectedPaths: ['one/SKILL.md'] }, initial);
    await db.update(companySkillSources).set({ automaticUpdates: true, nextSyncAt: new Date(0), refreshUserId: 'slow' }).where(eq(companySkillSources.id, slow.source.id));
    await db.update(companySkillSources).set({ automaticUpdates: true, nextSyncAt: new Date(1), refreshUserId: 'fast' }).where(eq(companySkillSources.id, fast.source.id));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const scans = vi.fn();
    const checks = vi.fn();
    const worker = skillSourceSyncService(db, { context: async setup => setup.refreshUserId === 'slow' ? {
      ...initial, read: () => {
        const reader = githubFixture({ 'one/SKILL.md': md('changed') }, {}, 'b'.repeat(40));
        const open = reader.openSnapshot;
        reader.openSnapshot = async (...args) => { scans(); await held; return open(...args); };
        return reader;
      },
    } : { ...initial, read: () => { checks(); return initial.read(null); } } });
    let task!: Parameters<ReturnType<typeof createDeliveryWorkCoordinator>['register']>[1];
    const wake = vi.fn();
    worker.start({ register: (_queue, value) => { task = value; return { wake, ready: Promise.resolve(), stop: async () => {} }; } });
    const active = idleWorkSnapshot().active;
    let settled = false;
    const first = task.run(new AbortController().signal).then(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(scans).toHaveBeenCalledTimes(1), { timeout: 1000 });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
      await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1), { timeout: 1000 });
      expect(idleWorkSnapshot().active).toBeGreaterThan(active);
      let deadline = 0;
      await vi.waitFor(async () => {
        const [saved] = await db.select().from(companySkillSources).where(eq(companySkillSources.id, fast.source.id));
        expect(saved!.leaseToken).toBeNull();
        expect(saved!.nextSyncAt.getTime()).toBeGreaterThan(Date.now());
        deadline = saved!.nextSyncAt.getTime();
      }, { timeout: 1000 });
      expect(wake).toHaveBeenCalled();
      await task.run(new AbortController().signal);
      expect(task.nextRunAt!()).toBe(deadline);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(deadline + 1000));
      await task.run(new AbortController().signal);
      await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(2), { timeout: 1000 });
      expect(scans).toHaveBeenCalledTimes(1);
      wake.mockClear();
      release();
      await worker.stop();
      expect(wake).toHaveBeenCalled();
      expect(idleWorkSnapshot().active).toBe(active);
    } finally {
      vi.useRealTimers();
      release();
      await first;
      await worker.stop();
      await db.update(companies).set({ status: 'archived' }).where(eq(companies.id, isolatedCompany));
    }
  });
  it('bounds refresh concurrency and makes direct ticks wait for their results', async () => {
    const isolatedCompany = randomUUID();
    await db.insert(companies).values({ id: isolatedCompany, name: 'Bounded checks', issuePrefix: 'BCK' });
    const initial = { ...context, read: () => githubFixture({ 'one/SKILL.md': md('one') }) };
    for (let index = 0; index < 5; index++) {
      const created = await skillSourceService(db).create(isolatedCompany, {
        repositoryUrl: 'https://github.com/acme/skills', trackingRef: `bounded-${index}`,
        commitSha: 'a'.repeat(40), selectedPaths: ['one/SKILL.md'],
      }, initial);
      await db.update(companySkillSources).set({ nextSyncAt: new Date(0), automaticUpdates: true }).where(eq(companySkillSources.id, created.source.id));
    }
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = vi.fn();
    const worker = skillSourceSyncService(db, { context: async () => { entered(); await held; return initial; } });
    let settled = false;
    const pending = worker.tick().then(result => { settled = true; return result; });
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(4), { timeout: 1000 });
      expect(settled).toBe(false);
      release();
      expect((await pending).checked).toBe(5);
      expect(entered).toHaveBeenCalledTimes(5);
    } finally {
      release();
      await pending;
      await worker.stop();
      await db.update(companies).set({ status: 'archived' }).where(eq(companies.id, isolatedCompany));
    }
  });
});
