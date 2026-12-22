import { Router, type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response } from "express";

export type PrefixDispatchMountOptions = { scopeMiddlewareToRoutes?: boolean };
export type PrefixDispatchRouterOptions = {
  deepSplitPrefixes?: ReadonlySet<string> | readonly string[];
};
type DispatchStackLayer = { handle: RequestHandler & { stack?: unknown[] } };
type DispatchEntry = { order: number; layer: DispatchStackLayer };
type ExpressLayerLike = {
  handle: Function & { stack?: ExpressLayerLike[] };
  rawPath?: unknown;
  slash?: boolean;
  route?: { path?: unknown; stack?: ExpressLayerLike[] };
};

const recordedLayerMountPaths = new WeakMap<object, unknown>();
const ROUTER_USE_PATCHED = Symbol.for("paperclip.prefixDispatch.routerUsePatched");

function isExplicitMountPathArg(arg: unknown): boolean {
  let head = arg;
  while (Array.isArray(head) && head.length !== 0) {
    head = head[0];
  }
  return typeof head !== "function" && (typeof arg === "string" || arg instanceof RegExp || Array.isArray(arg));
}

function installRouterUseMountRecorder(): void {
  const proto = Router.prototype as unknown as {
    use: ((...args: unknown[]) => unknown) & { [ROUTER_USE_PATCHED]?: boolean };
  };
  if (proto.use[ROUTER_USE_PATCHED]) return;
  const originalUse = proto.use;
  const wrappedUse = function (this: { stack?: object[] }, ...args: unknown[]) {
    const stackBefore = Array.isArray(this?.stack) ? this.stack.length : 0;
    const result = originalUse.apply(this, args);
    const firstArg = args[0];
    if (Array.isArray(this?.stack) && this.stack.length > stackBefore && isExplicitMountPathArg(firstArg)) {
      for (let i = stackBefore; i < this.stack.length; i++) {
        recordedLayerMountPaths.set(this.stack[i]!, firstArg);
      }
    }
    return result;
  } as typeof proto.use;
  wrappedUse[ROUTER_USE_PATCHED] = true;
  proto.use = wrappedUse;
}

installRouterUseMountRecorder();

export type PrefixDispatchRouter = RequestHandler & {
  stack: DispatchStackLayer[];
  use: {
    (handler: RequestHandler | ErrorRequestHandler, options?: PrefixDispatchMountOptions): PrefixDispatchRouter;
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

function normalizeDeepSplitPrefixes(
  prefixes?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> {
  const normalized = new Set<string>();
  if (!prefixes) return normalized;
  for (const entry of prefixes) {
    const cleaned = entry.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
    if (cleaned.length > 0) normalized.add(cleaned);
  }
  return normalized;
}

function extractBucketKeysForPath(
  fullPath: string,
  isPrefixMiddleware: boolean,
  deepSplitPrefixes: ReadonlySet<string>,
): string[] | null {
  const normalized = fullPath.length > 1 ? fullPath.replace(/\/+$/, "") : fullPath;
  if (normalized === "/") return isPrefixMiddleware ? null : ["__root__"];
  if (!normalized.startsWith("/")) return null;
  const segments = normalized.slice(1).split("/");
  if (segments.some((segment) => segment.length === 0)) return null;
  const seg1 = segments[0]!;
  if (!isStaticSegment(seg1)) return null;
  const s1 = seg1.toLowerCase();
  if (!deepSplitPrefixes.has(s1)) return [`seg1:${s1}`];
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

function addKeysForPath(
  fullPath: string,
  isMiddleware: boolean,
  deepSplitPrefixes: ReadonlySet<string>,
  keys: Set<string>,
): boolean {
  const bucketKeys = extractBucketKeysForPath(fullPath, isMiddleware, deepSplitPrefixes);
  if (!bucketKeys) return false;
  for (const key of bucketKeys) keys.add(key);
  return true;
}

function analyzeRouterKeys(
  handler: Function & { stack?: ExpressLayerLike[] },
  prefix: string,
  scopeMiddlewareToRoutes: boolean,
  deepSplitPrefixes: ReadonlySet<string>,
  keys: Set<string>,
): boolean {
  if (!Array.isArray(handler.stack)) return false;
  for (const layer of handler.stack) {
    const recordedOrRawPath = recordedLayerMountPaths.get(layer) ?? layer.rawPath;
    if (layer.route || (!Array.isArray(layer.handle.stack) && !layer.slash && layer.handle.length !== 4)) {
      const isMiddleware = !layer.route;
      const rawLayerPath = layer.route
        ? layer.route.path
        : (recordedOrRawPath ?? (layer.slash ? "/" : undefined));
      const paths = collectRawPaths(rawLayerPath);
      if (!paths || paths.length === 0) return false;
      for (const p of paths) {
        if (!addKeysForPath(joinRoutePaths(prefix, p), isMiddleware, deepSplitPrefixes, keys)) return false;
      }
      continue;
    }
    if (Array.isArray(layer.handle.stack)) {
      if (layer.slash) {
        if (!analyzeRouterKeys(layer.handle, prefix, scopeMiddlewareToRoutes, deepSplitPrefixes, keys)) return false;
        continue;
      }
      const mountPaths = collectRawPaths(recordedOrRawPath ?? (layer.slash ? "/" : undefined));
      if (!mountPaths || mountPaths.length === 0) return false;
      for (const mountPath of mountPaths) {
        if (!analyzeRouterKeys(layer.handle, joinRoutePaths(prefix, mountPath), scopeMiddlewareToRoutes, deepSplitPrefixes, keys)) return false;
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
  deepSplitPrefixes: ReadonlySet<string>,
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
      if (!deepSplitPrefixes.has(s1)) {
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

export function createPrefixDispatchRouter(options?: PrefixDispatchRouterOptions): PrefixDispatchRouter {
  const deepSplitPrefixes = normalizeDeepSplitPrefixes(options?.deepSplitPrefixes);
  const stack: DispatchStackLayer[] = [];
  const buckets = new Map<string, DispatchEntry[]>();
  const fallback: DispatchEntry[] = [];
  const errorHandlers: DispatchEntry[] = [];
  let mountCount = 0;
  let indexedCount = 0;
  let fallbackCount = 0;

  const dispatch: PrefixDispatchRouter = ((req: Request, res: Response, outNext: NextFunction) => {
    const candidates = collectCandidateBuckets(extractRequestPath(req), buckets, fallback, deepSplitPrefixes);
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
      while (idx < candidates.length && candidates[idx]!.order <= lastOrder) idx++;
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
    pathOrHandler: string | RequestHandler | ErrorRequestHandler,
    handlerOrOptions?: RequestHandler | ErrorRequestHandler | PrefixDispatchMountOptions,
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
    const provable = validStaticMount && (
      Array.isArray(handler.stack)
        ? analyzeRouterKeys(handler, inspectPrefix, options?.scopeMiddlewareToRoutes === true, deepSplitPrefixes, keys)
        : (hasPath && mountPath !== "/" && handler.length !== 4 && addKeysForPath(inspectPrefix, true, deepSplitPrefixes, keys))
    );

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
