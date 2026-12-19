import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { companies, agents, goals, issues, companyMemberships, issueRecoveryActions, createDb } from '@paperclipai/db';
import { startEmbeddedPostgresTestDatabase } from './helpers/embedded-postgres.js';
import { issueRoutes } from '../routes/issues.js';
import { errorHandler } from '../middleware/index.js';
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from '../services/issue-execution-policy.js';
const wakeup = vi.hoisted(() => vi.fn(async (_agentId: string, _options: unknown) => null));
vi.mock('../services/heartbeat.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/heartbeat.js')>()),
  heartbeatService: () => ({
    wakeup,
    getRun: async () => null,
    getActiveRunForAgent: async () => null,
    reportRunActivity: async () => undefined
  })
}));
let actorOverride: any = null;
let temporary: any, db: ReturnType<typeof createDb>, app: express.Express;
const observations: any[] = [];
beforeAll(async () => {
  temporary = await startEmbeddedPostgresTestDatabase('c4-persisted-');
  db = createDb(temporary.connectionString);
}, 90000);
afterAll(async () => {
  writeFileSync('c4-observations.json', JSON.stringify(observations, null, 2));
  await temporary?.cleanup();
}, 90000);
async function fixture(status: typeof issues.$inferInsert.status, hold = true) {
  actorOverride = null;
  const companyId = randomUUID(),
    reviewer = randomUUID(),
    executor = randomUUID(),
    id = randomUUID(),
    goalId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: 'Isolated C4',
    issuePrefix: 'C' + companyId.slice(0, 7)
  });
  await db.insert(agents).values([reviewer, executor].map(id => ({
    id,
    companyId,
    name: id,
    adapterType: 'process',
    adapterConfig: {},
    runtimeConfig: {},
    status: 'active'
  })));
  await db.insert(goals).values({
    id: goalId,
    companyId,
    title: 'Unrelated goal'
  });
  const policy = normalizeIssueExecutionPolicy({
    stages: [{
      type: 'review',
      participants: [{
        type: 'agent',
        agentId: reviewer
      }]
    }]
  })!;
  const state = {
    status: 'pending',
    currentStageId: policy.stages[0].id,
    currentStageIndex: 0,
    currentStageType: 'review',
    currentParticipant: {
      type: 'agent',
      agentId: reviewer
    },
    returnAssignee: {
      type: 'agent',
      agentId: executor
    },
    reviewRequest: {
      instructions: 'Original independent review'
    },
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: {
      status: 'cleared',
      clearReason: 'manual',
      clearedAt: '2026-11-28T00:00:00.000Z',
      attemptCount: 2,
      nextCheckAt: null,
      lastTriggeredAt: null,
      notes: null,
      scheduledBy: null,
      kind: null,
      serviceName: null,
      externalRef: null,
      timeoutAt: null,
      maxAttempts: null,
      recoveryPolicy: null
    }
  };
  expect(parseIssueExecutionState(state), 'valid persisted state').not.toBeNull();
  await db.insert(issues).values({
    id,
    companyId,
    title: 'C4 isolated task',
    status,
    statusVersion: 17,
    assigneeAgentId: reviewer,
    executionPolicy: {
      ...policy
    },
    executionState: state,
    blockedTransitionAt: status === 'blocked' ? new Date('2026-11-28T00:00:00Z') : null,
    monitorAttemptCount: 2,
    monitorNotes: 'Retained monitor',
    monitorScheduledBy: 'assignee'
  });
  if (hold) await db.insert(issueRecoveryActions).values({
    companyId,
    sourceIssueId: id,
    kind: 'missing_disposition',
    cause: 'missing_pending_review_stage',
    fingerprint: id,
    ownerAgentId: executor,
    returnOwnerAgentId: executor,
    nextAction: 'Record outcomes without replay',
    evidence: {
      unsettled: true
    }
  });
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actorOverride ?? {
      type: 'board',
      userId: 'local-board',
      source: 'local_implicit',
      companyIds: [companyId],
      isInstanceAdmin: false
    };
    next();
  });
  app.use('/api', issueRoutes(db, {} as Parameters<typeof issueRoutes>[1]));
  app.use(errorHandler);
  return {
    id,
    goalId,
    companyId,
    reviewer,
    executor,
    policy,
    state
  };
}
async function snapshot(id: string) {
  const [row] = await db.select().from(issues).where(eq(issues.id, id));
  const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, id));
  return {
    row: {
      ...row,
      executionState: row.executionState as ReturnType<typeof parseIssueExecutionState>
    },
    holds
  };
}
for (const status of ['blocked', 'in_progress', 'in_review'] as const) it(`${status} goal-only PATCH preserves persisted review, version, holds and monitor`, async () => {
  const f = await fixture(status);
  const before = await snapshot(f.id);
  wakeup.mockClear();
  const res = await request(app).patch('/api/issues/' + f.id).send({
    goalId: f.goalId
  });
  const after = await snapshot(f.id);
  observations.push({
    case: status,
    http: res.status,
    error: res.status !== 200 ? res.body : null,
    before,
    after,
    wakes: wakeup.mock.calls
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(after.row.goalId).toBe(f.goalId);
  for (const key of ['status', 'statusVersion', 'blockedTransitionAt', 'assigneeAgentId', 'assigneeUserId', 'executionState', 'executionPolicy', 'unblockDescriptor', 'monitorNextCheckAt', 'monitorWakeRequestedAt', 'monitorLastTriggeredAt', 'monitorAttemptCount', 'monitorNotes', 'monitorScheduledBy'] as const) expect(after.row[key], key).toEqual(before.row[key]);
  expect(after.holds).toEqual(before.holds);
  expect(wakeup).not.toHaveBeenCalled();
});
it('explicit recovery takes ordinary transition while retaining pending reviewer and return owner', async () => {
  const f = await fixture('blocked', false);
  const res = await request(app).patch('/api/issues/' + f.id).send({
    status: 'in_review'
  });
  const after = await snapshot(f.id);
  observations.push({
    case: 'explicit recovery',
    http: res.status,
    body: res.status !== 200 ? res.body : null,
    after
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(after.row.status).toBe('in_review');
  expect(after.row.statusVersion).toBe(18);
  expect(after.row.blockedTransitionAt).toBeNull();
  expect(after.row.executionState?.currentParticipant).toEqual(f.state.currentParticipant);
  expect(after.row.executionState?.returnAssignee).toEqual(f.state.returnAssignee);
});
for (const transition of ['reviewRequest', 'assignment', 'policy', 'removal']) it(`explicit ${transition} retains ordinary persisted transition`, async () => {
  const f = await fixture('blocked', false);
  wakeup.mockClear();
  const body = transition === 'reviewRequest' ? {
    reviewRequest: {
      instructions: 'Updated explicit request'
    }
  } : transition === 'assignment' ? {
    assigneeAgentId: f.reviewer
  } : transition === 'policy' ? {
    executionPolicy: {
      ...f.policy,
      maxReviewRounds: 7
    }
  } : {
    executionPolicy: null
  };
  const res = await request(app).patch('/api/issues/' + f.id).send(body);
  const after = await snapshot(f.id);
  observations.push({
    case: transition,
    http: res.status,
    error: res.status !== 200 ? res.body : null,
    after,
    wakes: wakeup.mock.calls
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  if (transition === 'removal') {
    expect(after.row.executionState?.status).toBe('idle');
    expect(after.row.executionState?.currentParticipant).toBeNull();
    expect(after.row.executionState?.monitor?.status).toBe('cleared');
    expect(after.row.executionState?.monitor?.attemptCount).toBe(2);
    expect(after.row.status).toBe('blocked');
  } else {
    expect(after.row.status).toBe('in_review');
    expect(after.row.executionState?.currentParticipant?.agentId).toBe(f.reviewer);
    expect(after.row.executionState?.returnAssignee?.agentId).toBe(f.executor);
  }
});
it('foreign company requester is refused without persistence', async () => {
  const f = await fixture('blocked');
  const before = await snapshot(f.id);
  actorOverride = {
    type: 'board',
    userId: 'foreign-user',
    source: 'session',
    companyIds: [],
    isInstanceAdmin: false
  };
  const res = await request(app).patch('/api/issues/' + f.id).send({
    goalId: f.goalId
  });
  observations.push({
    case: 'foreign requester',
    http: res.status,
    body: res.body
  });
  expect(res.status).toBe(404);
  expect(await snapshot(f.id)).toEqual(before);
});
it('MCP requester cannot decide a pending review', async () => {
  const f = await fixture('in_review', false);
  await db.insert(companyMemberships).values({
    companyId: f.companyId,
    principalType: 'user',
    principalId: 'unrelated-user',
    status: 'active',
    membershipRole: 'member'
  });
  const before = await snapshot(f.id);
  actorOverride = {
    type: 'board',
    userId: 'unrelated-user',
    source: 'mcp_oauth',
    companyIds: [f.companyId],
    isInstanceAdmin: false
  };
  const res = await request(app).patch('/api/issues/' + f.id).send({
    status: 'done',
    comment: 'Cannot approve another participant review'
  });
  observations.push({
    case: 'non-reviewer denial',
    http: res.status,
    body: res.body
  });
  expect(res.status).toBe(403);
  expect(res.body.code).toBe('MCP_REVIEW_REQUIRED');
  expect(await snapshot(f.id)).toEqual(before);
});
it('active reviewer approval persists decision and completion', async () => {
  const f = await fixture('in_review', false);
  const policy = normalizeIssueExecutionPolicy({
    stages: [{
      type: 'review',
      participants: [{
        type: 'user',
        userId: 'local-board'
      }]
    }]
  })!;
  const state = {
    ...f.state,
    currentStageId: policy.stages[0].id,
    currentParticipant: {
      type: 'user',
      userId: 'local-board',
      agentId: null
    }
  };
  await db.update(issues).set({
    executionPolicy: {
      ...policy
    },
    executionState: state,
    assigneeAgentId: null,
    assigneeUserId: 'local-board'
  }).where(eq(issues.id, f.id));
  wakeup.mockClear();
  const res = await request(app).patch('/api/issues/' + f.id).send({
    status: 'done',
    comment: 'Independent reviewer approves'
  });
  const after = await snapshot(f.id);
  observations.push({
    case: 'reviewer approval',
    http: res.status,
    error: res.status !== 200 ? res.body : null,
    after,
    wakes: wakeup.mock.calls
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(after.row.status).toBe('done');
  expect(after.row.executionState?.lastDecisionOutcome).toBe('approved');
});
it('ordinary reviewer changes-requested return queues original executor once', async () => {
  const f = await fixture('in_review', false);
  const policy = normalizeIssueExecutionPolicy({
    stages: [{
      type: 'review',
      participants: [{
        type: 'user',
        userId: 'local-board'
      }]
    }]
  })!;
  const state = {
    ...f.state,
    currentStageId: policy.stages[0].id,
    currentParticipant: {
      type: 'user',
      userId: 'local-board',
      agentId: null
    }
  };
  await db.update(issues).set({
    executionPolicy: {
      ...policy
    },
    executionState: state,
    assigneeAgentId: null,
    assigneeUserId: 'local-board'
  }).where(eq(issues.id, f.id));
  wakeup.mockClear();
  const res = await request(app).patch('/api/issues/' + f.id).send({
    status: 'in_progress',
    comment: 'Changes requested; return remaining work to original executor'
  });
  await new Promise(resolve => setTimeout(resolve, 50));
  const after = await snapshot(f.id);
  observations.push({
    case: 'reviewer return',
    http: res.status,
    error: res.status !== 200 ? res.body : null,
    after,
    wakes: wakeup.mock.calls
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(after.row.status).toBe('in_progress');
  expect(after.row.assigneeAgentId).toBe(f.executor);
  expect(after.row.executionState?.lastDecisionOutcome).toBe('changes_requested');
  expect(wakeup).toHaveBeenCalledTimes(1);
  expect(wakeup.mock.calls[0][0]).toBe(f.executor);
});
