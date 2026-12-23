import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler, Response } from "express";

export const AUTHORIZATION_READ_MAX_AGE_MS = 2_000;

type ReadScope = { open: boolean; check?: boolean; entries: Map<string, { value: Promise<unknown>; readAt: number }> };

const reads = new AsyncLocalStorage<ReadScope>();

type SeededActorAgent = {
  id: string;
  companyId: string;
  role: string;
  status: string;
  reportsTo: string | null;
  permissions: Record<string, unknown> | null | undefined;
  readAt: number;
};

type SeededActorRunPolicy = {
  runId: string;
  companyId: string;
  agentId: string;
  executionPolicy: unknown;
  readAt: number;
};

type SeededActorAuthorizationContext = {
  db: unknown;
  agent?: SeededActorAgent;
  runPolicy?: SeededActorRunPolicy;
};

const seededActorContexts = new WeakMap<object, SeededActorAuthorizationContext>();

export function clearSeededActorAuthorizationContext(actor: object | null | undefined) {
  if (actor && typeof actor === "object") {
    seededActorContexts.delete(actor);
  }
}

export function seedActorAuthorizationContext(
  actor: object,
  context: {
    db: unknown;
    agent?: Omit<SeededActorAgent, "readAt"> & { readAt?: number };
    runPolicy?: Omit<SeededActorRunPolicy, "readAt"> & { readAt?: number };
  },
  res?: Response,
) {
  const now = Date.now();
  const agentReadAt = context.agent ? (context.agent.readAt ?? now) : undefined;
  const agent = context.agent && agentReadAt !== undefined && now - agentReadAt <= AUTHORIZATION_READ_MAX_AGE_MS
    ? { ...context.agent, readAt: agentReadAt }
    : undefined;
  const runReadAt = context.runPolicy ? (context.runPolicy.readAt ?? now) : undefined;
  const runPolicy = context.runPolicy && runReadAt !== undefined && now - runReadAt <= AUTHORIZATION_READ_MAX_AGE_MS
    ? { ...context.runPolicy, readAt: runReadAt }
    : undefined;
  if (!agent && !runPolicy) {
    seededActorContexts.delete(actor);
    return;
  }
  seededActorContexts.set(actor, { db: context.db, agent, runPolicy });
  if (res && typeof res.once === "function") {
    const clear = () => {
      clearSeededActorAuthorizationContext(actor);
    };
    res.once("finish", clear);
    res.once("close", clear);
  }
}

export function readSeededActorAgent(actor: object | null | undefined, db: unknown, agentId: string) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  const agent = entry && entry.db === db ? entry.agent : undefined;
  if (!agent || Date.now() - agent.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  if (agent.id !== agentId) return undefined;
  const { readAt: _readAt, ...row } = agent;
  return row;
}

function readVerifiedSeededRun(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  const run = entry && entry.db === db ? entry.runPolicy : undefined;
  if (!run || Date.now() - run.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  if (run.runId !== runId || run.companyId !== companyId || run.agentId !== agentId) return undefined;
  return run;
}

function asExecutionPolicyRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function readSeededActorRunPolicy(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  const run = readVerifiedSeededRun(actor, db, runId, companyId, agentId);
  if (!run) return undefined;
  const executionPolicy = asExecutionPolicyRecord(run.executionPolicy);
  return executionPolicy ? { companyId: run.companyId, executionPolicy } : null;
}

export function readSeededActorRunRow(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  const run = readVerifiedSeededRun(actor, db, runId, companyId, agentId);
  if (!run) return undefined;
  const executionPolicy = asExecutionPolicyRecord(run.executionPolicy);
  return {
    companyId: run.companyId,
    agentId: run.agentId,
    contextSnapshot: executionPolicy ? { executionPolicy } : {},
  };
}

/** One authorization pass, never the mutation or a later reauthorization. */
export function withFreshAuthorizationReads<T>(check: () => Promise<T>): Promise<T> {
  const scope: ReadScope = { open: true, check: true, entries: new Map() };
  return reads.run(scope, async () => {
    try { return await check(); }
    finally { scope.open = false; scope.entries.clear(); }
  });
}

export function readOncePerAuthorizationCheck<T>(key: string, read: () => Promise<T>): Promise<T> {
  return authorizationCheckScopeActive() ? readOncePerRequest(key, read) : read();
}

export function authorizationCheckScopeActive(): boolean {
  const scope = reads.getStore();
  return scope?.check === true && scope.open;
}

function closeWhenResponseStarts(res: Response, close: () => void) {
  const { write, flushHeaders, writeHead, end } = res;
  if (typeof write === "function") {
    res.write = function (this: Response, ...args: Parameters<Response["write"]>) {
      close();
      return write.apply(this, args);
    } as Response["write"];
  }
  if (typeof flushHeaders === "function") {
    res.flushHeaders = function (this: Response) {
      close();
      return flushHeaders.call(this);
    };
  }
  if (typeof writeHead === "function") {
    res.writeHead = function (this: Response, ...args: Parameters<Response["writeHead"]>) {
      close();
      return writeHead.apply(this, args);
    } as Response["writeHead"];
  }
  if (typeof end === "function") {
    res.end = function (this: Response, ...args: unknown[]) {
      close();
      return (end as (...endArgs: unknown[]) => Response).apply(this, args);
    } as Response["end"];
  }
  res.once("finish", close);
  res.once("close", close);
}

export const authorizationReadScope: RequestHandler = (req, res, next) => {
  const actor = req.actor;
  const clearSeed = () => {
    clearSeededActorAuthorizationContext(actor);
    if (req.actor !== actor) {
      clearSeededActorAuthorizationContext(req.actor);
    }
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    closeWhenResponseStarts(res, clearSeed);
    next();
    return;
  }
  const scope: ReadScope = { open: true, entries: new Map() };
  if (actor?.type === "board" && actor.source === "session" && actor.userId && typeof actor.isInstanceAdmin === "boolean") {
    scope.entries.set(`admin:${actor.userId}`, { value: Promise.resolve(actor.isInstanceAdmin), readAt: Date.now() });
  }
  closeWhenResponseStarts(res, () => {
    scope.open = false;
    scope.entries.clear();
    clearSeed();
  });
  reads.run(scope, next);
};

export function readOncePerRequest<T>(key: string, read: () => Promise<T>): Promise<T> {
  const scope = reads.getStore();
  if (!scope?.open) return read();
  const now = Date.now();
  const cached = scope.entries.get(key);
  if (cached && now - cached.readAt <= AUTHORIZATION_READ_MAX_AGE_MS) return cached.value as Promise<T>;
  const entry = { value: read() as Promise<unknown>, readAt: now };
  scope.entries.set(key, entry);
  entry.value.catch(() => {
    if (scope.entries.get(key) === entry) scope.entries.delete(key);
  });
  return entry.value as Promise<T>;
}
