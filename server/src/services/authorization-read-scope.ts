import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler, Response } from "express";

export const AUTHORIZATION_READ_MAX_AGE_MS = 2_000;

type ReadScope = { open: boolean; check?: boolean; entries: Map<string, { value: Promise<unknown>; readAt: number }> };

const reads = new AsyncLocalStorage<ReadScope>();

type SeededActorAuthorizationContext = {
  db: unknown;
  readAt: number;
  agent?: {
    id: string;
    companyId: string;
    role: string;
    status: string;
    reportsTo: string | null;
    permissions: Record<string, unknown> | null | undefined;
  };
  runPolicy?: {
    runId: string;
    companyId: string;
    agentId: string;
    executionPolicy: unknown;
  };
};

const seededActorContexts = new WeakMap<object, SeededActorAuthorizationContext>();

export function seedActorAuthorizationContext(
  actor: object,
  context: Omit<SeededActorAuthorizationContext, "readAt">,
  res?: Response,
) {
  seededActorContexts.set(actor, { ...context, readAt: Date.now() });
  if (res && typeof res.once === "function") {
    const clear = () => {
      seededActorContexts.delete(actor);
    };
    res.once("finish", clear);
    res.once("close", clear);
  }
}

export function readSeededActorAgent(actor: object | null | undefined, db: unknown, agentId: string) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  if (!entry || entry.db !== db || Date.now() - entry.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  const agent = entry.agent;
  return agent && agent.id === agentId ? agent : undefined;
}

export function readSeededActorRunPolicy(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  if (!entry || entry.db !== db || Date.now() - entry.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  const run = entry.runPolicy;
  if (!run || run.runId !== runId || run.companyId !== companyId || run.agentId !== agentId) return undefined;
  return run.executionPolicy && typeof run.executionPolicy === "object" && !Array.isArray(run.executionPolicy)
    ? { companyId: run.companyId, executionPolicy: run.executionPolicy as Record<string, unknown> }
    : null;
}

export function readSeededActorRunRow(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  if (!entry || entry.db !== db || Date.now() - entry.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  const run = entry.runPolicy;
  if (!run || run.runId !== runId || run.companyId !== companyId || run.agentId !== agentId) return undefined;
  return {
    companyId: run.companyId,
    agentId: run.agentId,
    contextSnapshot: run.executionPolicy && typeof run.executionPolicy === "object" && !Array.isArray(run.executionPolicy)
      ? { executionPolicy: run.executionPolicy }
      : {},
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
  const { write, flushHeaders, writeHead } = res;
  res.write = function (this: Response, ...args: Parameters<Response["write"]>) {
    close();
    return write.apply(this, args);
  } as Response["write"];
  res.flushHeaders = function (this: Response) {
    close();
    return flushHeaders.call(this);
  };
  res.writeHead = function (this: Response, ...args: Parameters<Response["writeHead"]>) {
    close();
    return writeHead.apply(this, args);
  } as Response["writeHead"];
  res.once("finish", close);
  res.once("close", close);
}

export const authorizationReadScope: RequestHandler = (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    next();
    return;
  }
  const scope: ReadScope = { open: true, entries: new Map() };
  const actor = req.actor;
  if (actor?.type === "board" && actor.source === "session" && actor.userId && typeof actor.isInstanceAdmin === "boolean") {
    scope.entries.set(`admin:${actor.userId}`, { value: Promise.resolve(actor.isInstanceAdmin), readAt: Date.now() });
  }
  closeWhenResponseStarts(res, () => {
    scope.open = false;
    scope.entries.clear();
    if (actor && typeof actor === "object") {
      seededActorContexts.delete(actor);
    }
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
