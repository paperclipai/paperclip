import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";

export type PrefixDispatchMountOptions = { scopeMiddlewareToRoutes?: boolean };
type DispatchStackLayer = { handle: RequestHandler & { stack?: unknown[] } };
type DispatchEntry = { order: number; layer: DispatchStackLayer };
type ExpressLayerLike = {
  handle: Function & { stack?: ExpressLayerLike[] };
  rawPath?: unknown;
  slash?: boolean;
  route?: { path?: unknown; stack?: ExpressLayerLike[] };
};

export type PrefixDispatchRouter = RequestHandler & {
  stack: DispatchStackLayer[];
  use: {
    (handler: RequestHandler, options?: PrefixDispatchMountOptions): PrefixDispatchRouter;
    (path: string, handler: RequestHandler, options?: PrefixDispatchMountOptions): PrefixDispatchRouter;
  };
  inspect(): { totalMounts: number; indexedMounts: number; fallbackMounts: number; bucketCount: number };
};

const isStaticSegment = (segment: string) => segment.length > 0 && !/[:*(){}?+[\]\\]/.test(segment);
const isSingleParamSegment = (segment: string) =>
  segment.length > 1 && segment.charCodeAt(0) === 58 && !/[*(){}?+[\]\\/]/.test(segment.slice(1));

function joinRoutePaths(prefix: string, suffix: string): string {
  const cleanPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
  const cleanSuffix = suffix === "/" ? "" : suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${cleanPrefix}${cleanSuffix}` || "/";
}

function extractBucketKeysForPath(fullPath: string, isPrefixMiddleware: boolean): string[] | null {
  const normalized = fullPath.length > 1 ? fullPath.replace(/\/+$/, "") : fullPath;
  if (normalized === "/") return isPrefixMiddleware ? null : ["__root__"];
  if (!normalized.startsWith("/")) return null;
  const segments = normalized.slice(1).split("/");
  if (segments.some((segment) => segment.length === 0)) return null;
  const seg1 = segments[0]!;
  if (!isStaticSegment(seg1)) return null;
  const s1 = seg1.toLowerCase();
  if (s1 !== "companies" && s1 !== "issues") return [`seg1:${s1}`];
  if (segments.length === 1) return [isPrefixMiddleware ? `${s1}:*` : `${s1}:__root__`];
  const seg2 = segments[1]!;
  if (segments.length === 2) {
    if (isStaticSegment(seg2)) return [`${s1}:s2:${seg2.toLowerCase()}`];
    if (isSingleParamSegment(seg2)) return [isPrefixMiddleware ? `${s1}:*` : `${s1}:__root__`];
    return [`${s1}:*`];
  }
  const seg3 = segments[2]!;
  if (isStaticSegment(seg2)) return [`${s1}:s2:${seg2.toLowerCase()}`];
  if (isSingleParamSegment(seg2) && isStaticSegment(seg3)) return [`${s1}:${seg3.toLowerCase()}`];
  return [`${s1}:*`];
}

function collectRawPaths(rawPath: unknown): string[] | null {
  if (typeof rawPath === "string") return [rawPath];
  if (!Array.isArray(rawPath)) return null;
  const out: string[] = [];
  for (const item of rawPath) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function analyzeRouterKeys(
  handler: Function & { stack?: ExpressLayerLike[] },
  prefix: string,
  scopeMiddlewareToRoutes: boolean,
  keys: Set<string>,
): boolean {
  if (!Array.isArray(handler.stack)) return false;
  for (const layer of handler.stack) {
    if (layer.route || (!Array.isArray(layer.handle.stack) && !layer.slash && layer.handle.length !== 4)) {
      const isMiddleware = !layer.route;
      const paths = collectRawPaths(layer.rawPath ?? layer.route?.path);
      if (!paths || paths.length === 0) return false;
      for (const p of paths) {
        const bucketKeys = extractBucketKeysForPath(joinRoutePaths(prefix, p), isMiddleware);
        if (!bucketKeys) return false;
        for (const key of bucketKeys) keys.add(key);
      }
      continue;
    }
    if (Array.isArray(layer.handle.stack)) {
      if (layer.slash) {
        if (!analyzeRouterKeys(layer.handle, prefix, scopeMiddlewareToRoutes, keys)) return false;
        continue;
      }
      const mountPaths = collectRawPaths(layer.rawPath);
      if (!mountPaths || mountPaths.length === 0) return false;
      for (const mountPath of mountPaths) {
        if (!analyzeRouterKeys(layer.handle, joinRoutePaths(prefix, mountPath), scopeMiddlewareToRoutes, keys)) return false;
      }
      continue;
    }
    if (layer.handle.length !== 4 && layer.slash && !scopeMiddlewareToRoutes) return false;
  }
  return true;
}

function mergeSortedEntries(lists: DispatchEntry[][]): DispatchEntry[] {
  const cursors = new Array<number>(lists.length).fill(0);
  const merged: DispatchEntry[] = [];
  let lastOrder = -1;
  while (true) {
    let minOrder = Infinity;
    let minEntry: DispatchEntry | null = null;
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i]!;
      let cursor = cursors[i]!;
      while (cursor < list.length && list[cursor]!.order <= lastOrder) cursor++;
      cursors[i] = cursor;
      if (cursor < list.length && list[cursor]!.order < minOrder) {
        minOrder = list[cursor]!.order;
        minEntry = list[cursor]!;
      }
    }
    if (!minEntry) break;
    merged.push(minEntry);
    lastOrder = minOrder;
  }
  return merged;
}

function extractRequestPath(req: Request): string {
  const rawUrl = req.url;
  if (typeof rawUrl === "string" && rawUrl.charCodeAt(0) === 47) {
    const queryIndex = rawUrl.indexOf("?");
    return queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  }
  return req.path || "/";
}

function collectCandidateBuckets(
  path: string,
  buckets: Map<string, DispatchEntry[]>,
  fallback: DispatchEntry[],
): DispatchEntry[] | null {
  const len = path.length;
  const effectiveEnd = len > 1 && path.charCodeAt(len - 1) === 47 ? len - 1 : len;
  let b0: DispatchEntry[] | undefined;
  let b1: DispatchEntry[] | undefined;
  let b2: DispatchEntry[] | undefined;

  if (effectiveEnd <= 1) {
    b0 = buckets.get("__root__");
  } else {
    const slash1 = path.indexOf("/", 1);
    const seg1End = slash1 === -1 || slash1 >= effectiveEnd ? effectiveEnd : slash1;
    const seg1 = path.slice(1, seg1End);
    if (seg1.length > 0) {
      const s1 = seg1.toLowerCase();
      if (s1 !== "companies" && s1 !== "issues") {
        b0 = buckets.get(`seg1:${s1}`);
      } else if (seg1End === effectiveEnd) {
        b0 = buckets.get(`${s1}:__root__`);
        b1 = buckets.get(`${s1}:*`);
      } else {
        const seg2Start = seg1End + 1;
        const slash2 = path.indexOf("/", seg2Start);
        const seg2End = slash2 === -1 || slash2 >= effectiveEnd ? effectiveEnd : slash2;
        const seg2 = path.slice(seg2Start, seg2End);
        if (seg2End === effectiveEnd) {
          b0 = buckets.get(`${s1}:__root__`);
          b1 = seg2.length > 0 ? buckets.get(`${s1}:s2:${seg2.toLowerCase()}`) : undefined;
          b2 = buckets.get(`${s1}:*`);
        } else {
          const seg3Start = seg2End + 1;
          const slash3 = path.indexOf("/", seg3Start);
          const seg3End = slash3 === -1 || slash3 >= effectiveEnd ? effectiveEnd : slash3;
          const seg3 = path.slice(seg3Start, seg3End);
          b0 = seg2.length > 0 ? buckets.get(`${s1}:s2:${seg2.toLowerCase()}`) : undefined;
          b1 = seg3.length > 0 ? buckets.get(`${s1}:${seg3.toLowerCase()}`) : undefined;
          b2 = buckets.get(`${s1}:*`);
        }
      }
    }
  }

  let nonEmptyCount = 0;
  let singleList: DispatchEntry[] | null = null;
  if (b0 && b0.length > 0) { nonEmptyCount++; singleList = b0; }
  if (b1 && b1.length > 0) { nonEmptyCount++; singleList = b1; }
  if (b2 && b2.length > 0) { nonEmptyCount++; singleList = b2; }
  if (fallback.length > 0) { nonEmptyCount++; singleList = fallback; }
  if (nonEmptyCount === 0) return null;
  if (nonEmptyCount === 1) return singleList;

  const lists: DispatchEntry[][] = [];
  if (b0 && b0.length > 0) lists.push(b0);
  if (b1 && b1.length > 0) lists.push(b1);
  if (b2 && b2.length > 0) lists.push(b2);
  if (fallback.length > 0) lists.push(fallback);
  return mergeSortedEntries(lists);
}

function invokeSafe(fn: () => unknown, next: NextFunction): void {
  try {
    const ret = fn();
    if (ret && typeof (ret as Promise<unknown>).then === "function") {
      (ret as Promise<unknown>).then(undefined, (rejected) => next(rejected || new Error("Rejected promise")));
    }
  } catch (thrown) {
    next(thrown);
  }
}

export function createPrefixDispatchRouter(): PrefixDispatchRouter {
  const stack: DispatchStackLayer[] = [];
  const buckets = new Map<string, DispatchEntry[]>();
  const fallback: DispatchEntry[] = [];
  const errorHandlers: DispatchEntry[] = [];
  let mountCount = 0;
  let indexedCount = 0;
  let fallbackCount = 0;

  const dispatch: PrefixDispatchRouter = ((req: Request, res: Response, outNext: NextFunction) => {
    const candidates = collectCandidateBuckets(extractRequestPath(req), buckets, fallback);
    if (!candidates || candidates.length === 0) { outNext(); return; }
    let idx = 0;
    let errorIdx = 0;
    let lastOrder = -1;
    let sync = 0;

    const next = (err?: unknown) => {
      if (err === "router") { outNext(); return; }
      if (err && err !== "route") {
        while (errorIdx < errorHandlers.length && errorHandlers[errorIdx]!.order <= lastOrder) errorIdx++;
        if (errorIdx >= errorHandlers.length) { outNext(err); return; }
        const eh = errorHandlers[errorIdx++]!;
        lastOrder = eh.order;
        if (++sync > 100) { sync = 0; setImmediate(next, err); return; }
        const fn = eh.layer.handle as unknown as (e: unknown, rq: Request, rs: Response, cb: NextFunction) => unknown;
        invokeSafe(() => fn(err, req, res, next), next);
        sync = 0;
        return;
      }
      if (idx >= candidates.length) { outNext(); return; }
      if (++sync > 100) { sync = 0; setImmediate(next); return; }
      const entry = candidates[idx++]!;
      lastOrder = entry.order;
      invokeSafe(() => entry.layer.handle(req, res, next), next);
      sync = 0;
    };
    next();
  }) as PrefixDispatchRouter;

  dispatch.stack = stack;
  dispatch.use = ((
    pathOrHandler: string | RequestHandler,
    handlerOrOptions?: RequestHandler | PrefixDispatchMountOptions,
    maybeOptions?: PrefixDispatchMountOptions,
  ) => {
    const hasPath = typeof pathOrHandler === "string";
    const mountPath = hasPath ? pathOrHandler : "/";
    const handler = (hasPath ? handlerOrOptions : pathOrHandler) as RequestHandler & { stack?: ExpressLayerLike[] };
    const options = (hasPath ? maybeOptions : handlerOrOptions) as PrefixDispatchMountOptions | undefined;
    const order = mountCount++;

    if (!hasPath && handler.length === 4) {
      const layer: DispatchStackLayer = { handle: handler };
      stack.push(layer);
      errorHandlers.push({ order, layer });
      return dispatch;
    }

    let targetHandle = handler;
    let inspectPrefix = "";
    let validStaticMount = true;

    if (hasPath && mountPath !== "/") {
      const normalizedMount = mountPath.length > 1 ? mountPath.replace(/\/+$/, "") : mountPath;
      const mountSegments = normalizedMount.startsWith("/") ? normalizedMount.slice(1).split("/") : [];
      if (mountSegments.length === 0 || !mountSegments.every(isStaticSegment)) validStaticMount = false;
      const wrapper = Router();
      wrapper.use(mountPath, handler);
      targetHandle = wrapper as unknown as RequestHandler & { stack?: ExpressLayerLike[] };
      inspectPrefix = normalizedMount;
    }

    const layer: DispatchStackLayer = { handle: targetHandle };
    stack.push(layer);
    const entry: DispatchEntry = { order, layer };
    const keys = new Set<string>();
    const provable = validStaticMount && analyzeRouterKeys(handler, inspectPrefix, options?.scopeMiddlewareToRoutes === true, keys);

    if (!provable || keys.size === 0) {
      if (Array.isArray(handler.stack) && handler.stack.length === 0 && validStaticMount) {
        indexedCount++;
        return dispatch;
      }
      fallback.push(entry);
      fallbackCount++;
      return dispatch;
    }

    indexedCount++;
    for (const key of keys) {
      let bucket = buckets.get(key);
      if (!bucket) { bucket = []; buckets.set(key, bucket); }
      bucket.push(entry);
    }
    return dispatch;
  }) as PrefixDispatchRouter["use"];

  dispatch.inspect = () => ({ totalMounts: mountCount, indexedMounts: indexedCount, fallbackMounts: fallbackCount, bucketCount: buckets.size });
  return dispatch;
}
