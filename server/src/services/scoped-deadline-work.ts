import { randomUUID } from "node:crypto";
import type { DeadlineReconciliationSnapshot } from "./deadline-reconciliation.js";
import { takeCompanyWorkBatch } from "./company-work-batch.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import type { DeliveryQueue } from "./delivery-work-notifications.js";

type ScheduledEntry = { id: string; companyId: string; dueAt: number };

const MAX_TIMEOUT_MS = 2_147_483_647;

class BinaryMinHeap<T> {
  private readonly items: T[] = [];
  constructor(
    private readonly isBefore: (a: T, b: T) => boolean,
    private readonly onOp?: () => void,
  ) {}
  get size() { return this.items.length; }
  peek(): T | undefined { return this.items[0]; }
  push(item: T) {
    this.onOp?.();
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }
  pop(): T | undefined {
    const length = this.items.length;
    if (length === 0) return undefined;
    this.onOp?.();
    const min = this.items[0]!;
    const last = this.items.pop()!;
    if (length > 1) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return min;
  }
  buildFrom(source: T[]) {
    this.items.length = 0;
    for (let i = 0; i < source.length; i++) this.items.push(source[i]!);
    for (let i = (this.items.length >> 1) - 1; i >= 0; i--) this.siftDown(i);
  }
  private siftUp(index: number) {
    let i = index;
    const item = this.items[i]!;
    while (i > 0) {
      const parentIndex = (i - 1) >> 1;
      const parent = this.items[parentIndex]!;
      if (!this.isBefore(item, parent)) break;
      this.items[i] = parent;
      i = parentIndex;
    }
    this.items[i] = item;
  }
  private siftDown(index: number) {
    let i = index;
    const length = this.items.length;
    const item = this.items[i]!;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= length) break;
      const right = left + 1;
      let smallest = left;
      if (right < length && this.isBefore(this.items[right]!, this.items[left]!)) {
        smallest = right;
      }
      if (!this.isBefore(this.items[smallest]!, item)) break;
      this.items[i] = this.items[smallest]!;
      i = smallest;
    }
    this.items[i] = item;
  }
}

/** @internal Pass-local indexed admission queue for concurrent deadline checks. */
export function createAdmissionIndex<Entry extends ScheduledEntry>(options: {
  entries: ReadonlyMap<string, Entry>;
  owned: ReadonlySet<string>;
  busyKeys: Map<string, number>;
  keysOf(entry: Entry): readonly string[];
  readyAtOf(entry: Entry): number;
  onHeapOp?: () => void;
}) {
  type AdmissionNode = { entry: Entry; keys: readonly string[] | null; at: number };
  type ParkedBucket = { ready: BinaryMinHeap<AdmissionNode>; future: BinaryMinHeap<AdmissionNode> };
  const compareFuture = (a: AdmissionNode, b: AdmissionNode) =>
    a.at !== b.at ? a.at < b.at
      : a.entry.dueAt !== b.entry.dueAt ? a.entry.dueAt < b.entry.dueAt
        : a.entry.id < b.entry.id;
  const compareReady = (a: AdmissionNode, b: AdmissionNode) =>
    a.entry.dueAt !== b.entry.dueAt ? a.entry.dueAt < b.entry.dueAt : a.entry.id < b.entry.id;

  let initialized = false;
  const futureHeap = new BinaryMinHeap<AdmissionNode>(compareFuture, options.onHeapOp);
  const readyHeap = new BinaryMinHeap<AdmissionNode>(compareReady, options.onHeapOp);
  const blockedByKey = new Map<string, ParkedBucket>();

  const nodeKeys = (node: AdmissionNode): readonly string[] => {
    if (node.keys === null) node.keys = options.keysOf(node.entry);
    return node.keys;
  };
  const firstBusyKey = (keys: readonly string[]): string | undefined => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (options.busyKeys.has(key)) return key;
    }
    return undefined;
  };
  const insertNode = (node: AdmissionNode, now: number) => {
    if (node.at <= now) readyHeap.push(node);
    else futureHeap.push(node);
  };
  const parkOnKey = (blocker: string, node: AdmissionNode, now: number, promoteOthers: boolean) => {
    let bucket = blockedByKey.get(blocker);
    if (!bucket) {
      bucket = {
        ready: new BinaryMinHeap<AdmissionNode>(compareReady, options.onHeapOp),
        future: new BinaryMinHeap<AdmissionNode>(compareFuture, options.onHeapOp),
      };
      blockedByKey.set(blocker, bucket);
    }
    if (node.at <= now) bucket.ready.push(node);
    else bucket.future.push(node);
    if (!promoteOthers) return;
    const keys = nodeKeys(node);
    for (let i = 0; i < keys.length; i++) {
      const other = keys[i]!;
      if (other !== blocker && !options.busyKeys.has(other) && blockedByKey.has(other)) {
        promoteFromKey(other, now);
      }
    }
  };
  // Promote at most one unblocked representative per released key so shared-key
  // contention stays O(log K) per completion instead of re-parking every waiter.
  const promoteFromKey = (key: string, now: number) => {
    const bucket = blockedByKey.get(key);
    if (!bucket) return;
    while (bucket.future.size > 0 && bucket.future.peek()!.at <= now) {
      bucket.ready.push(bucket.future.pop()!);
    }
    while (bucket.ready.size > 0) {
      const node = bucket.ready.pop()!;
      const blocker = firstBusyKey(nodeKeys(node));
      if (blocker !== undefined) {
        parkOnKey(blocker, node, now, false);
        continue;
      }
      readyHeap.push(node);
      if (bucket.ready.size === 0 && bucket.future.size === 0) blockedByKey.delete(key);
      return;
    }
    while (bucket.future.size > 0) {
      const node = bucket.future.pop()!;
      const blocker = firstBusyKey(nodeKeys(node));
      if (blocker !== undefined) {
        parkOnKey(blocker, node, now, false);
        continue;
      }
      futureHeap.push(node);
      if (bucket.ready.size === 0 && bucket.future.size === 0) blockedByKey.delete(key);
      return;
    }
    blockedByKey.delete(key);
  };
  const init = (now: number) => {
    if (initialized) return;
    initialized = true;
    const future: AdmissionNode[] = [];
    const ready: AdmissionNode[] = [];
    for (const item of options.entries.values()) {
      if (options.owned.has(item.id)) continue;
      const node: AdmissionNode = { entry: item, keys: null, at: options.readyAtOf(item) };
      if (node.at <= now) ready.push(node);
      else future.push(node);
    }
    futureHeap.buildFrom(future);
    readyHeap.buildFrom(ready);
  };
  const enqueue = (id: string, now = Date.now()) => {
    if (!initialized) return;
    const item = options.entries.get(id);
    if (!item || options.owned.has(id)) return;
    insertNode({ entry: item, keys: null, at: options.readyAtOf(item) }, now);
  };
  const reserve = (keys: readonly string[]) => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      options.busyKeys.set(key, (options.busyKeys.get(key) ?? 0) + 1);
    }
  };
  const release = (keys: readonly string[], now?: number) => {
    let releasedAt = now;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const count = (options.busyKeys.get(key) ?? 1) - 1;
      if (count > 0) {
        options.busyKeys.set(key, count);
        continue;
      }
      options.busyKeys.delete(key);
      if (blockedByKey.has(key)) {
        releasedAt ??= Date.now();
        promoteFromKey(key, releasedAt);
      }
    }
  };
  const next = (now = Date.now()): { kind: "candidate"; candidate: Entry; keys: readonly string[] } | { kind: "wait"; wakeAt: number | null } => {
    init(now);
    while (futureHeap.size > 0 && futureHeap.peek()!.at <= now) {
      readyHeap.push(futureHeap.pop()!);
    }
    while (readyHeap.size > 0) {
      const node = readyHeap.pop()!;
      const keys = nodeKeys(node);
      const blocker = firstBusyKey(keys);
      if (blocker !== undefined) {
        parkOnKey(blocker, node, now, true);
        continue;
      }
      return { kind: "candidate", candidate: node.entry, keys };
    }
    while (futureHeap.size > 0) {
      const top = futureHeap.peek()!;
      const blocker = firstBusyKey(nodeKeys(top));
      if (blocker !== undefined) {
        futureHeap.pop();
        parkOnKey(blocker, top, now, true);
        continue;
      }
      return { kind: "wait", wakeAt: top.at };
    }
    return { kind: "wait", wakeAt: null };
  };
  return { enqueue, reserve, release, next };
}

/** Coalesced scope reconstruction and fair deadline dispatch. Domain owners
 * supply persistence, eligibility, and execution; this helper owns no SQL. */
export function registerScopedDeadlineWork<Entry extends ScheduledEntry, Scope>(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  options: {
    queue: DeliveryQueue;
    batchSize?: number;
    minimumPassIntervalMs?: number;
    /** Maximum ready scopes to process per pass (defaults to 25); yields every 25 scopes. */
    maxScopesPerPass?: number;
    /** Optional wall-clock budget (ms) for scope reconstruction within a single pass. */
    scopePassBudgetMs?: number;
    /** Whether throttled/deferred dirty hints keep the coordinator's idle hold active. Defaults to true. */
    holdIdleWhileDeferred?: boolean;
    concurrentChecks?: {
      limit: number;
      key(entry: Entry): string | readonly string[];
      // A pass otherwise ends only after its slowest check. Owners whose checks
      // can legitimately run for minutes may let idle slots keep admitting
      // entries that become due meanwhile, so one slow resource cannot hold
      // every other resource's saved deadline until it finishes. check() must
      // revalidate each entry against durable state, because an entry admitted
      // this way is not reconstructed first.
      admitDueWhileActive?: boolean;
    };
    reconstructionIntervalMs?: number | ((scope: Scope | undefined) => number);
    /** What the first pass after registration reconstructs; an unscoped reload by default. */
    initialHint?: string;
    backstop?(scope: Scope | undefined): number | null;
    beforePass?(): Promise<void>;
    beforeChecks?(entries: readonly Entry[]): void;
    decodeScope(hint: string): Scope | undefined;
    matches(entry: Entry, scope?: Scope): boolean;
    /**
     * Optional partition of `matches`: a scope whose key is defined can match
     * only entries with the same key. Then an entry is tested only against
     * the scopes of its own key (and unkeyed scopes), not against every scope.
     */
    scopeKey?: { entry(entry: Entry): string; scope(scope: Scope): string | undefined };
    load(scope?: Scope, signal?: AbortSignal): Promise<Entry[] | { rows: Entry[] | null; complete: boolean; keepUnseen?: boolean }>;
    // Owners may retain pending queue priority while refreshing eligibility.
    mergeEntry?(pending: Entry, loaded: Entry): Entry;
    priority?(entry: Entry): number;
    check(entry: Entry, signal?: AbortSignal): Promise<Entry | null>;
    onStop?(): void;
  },
  canRun: () => boolean,
) {
  if (options.concurrentChecks && (!Number.isInteger(options.concurrentChecks.limit) || options.concurrentChecks.limit < 1)) {
    throw new RangeError("Concurrent check limit must be a positive integer");
  }
  const ownerRevision = randomUUID();
  let revision = 0, running = false, stopped = false, lastRunFailed = false;
  const dirty = new Set<string>([options.initialHint ?? "*"]);
  const versions = new Map<string, number>();
  const scans = new Map<string, { version: number; seen: Set<string> }>();
  const entries = new Map<string, Entry>();
  const failures = new Map<string, { count: number; retryAt: number }>();
  const scopeFailures = new Map<string, { count: number; retryAt: number }>();
  const reconstructAfter = new Map<string, number>();
  let earliest = 0;
  let lastCompany: string | null = null;
  // Hints are immutable strings, so a decoded scope can be reused while the
  // hint is still referenced (dirty or scanning).
  const decodedScopes = new Map<string, Scope | undefined>();
  function decode(hint: string) {
    if (decodedScopes.has(hint)) return decodedScopes.get(hint);
    const scope = options.decodeScope(hint);
    decodedScopes.set(hint, scope);
    return scope;
  }
  function backstopAt(hint: string) {
    if (!options.backstop) return null;
    try { return options.backstop(decode(hint)); } catch { return null; }
  }
  const gate = (hint: string) => Math.max(reconstructAfter.get(hint) ?? 0, backstopAt(hint) ?? 0);
  const holdsIdle = (hint: string) => backstopAt(hint) === null;
  const holdsPendingIdle = (hint: string) => holdsIdle(hint)
    && (options.holdIdleWhileDeferred !== false
      || Math.max(earliest, gate(hint), scopeFailures.get(hint)?.retryAt ?? 0) <= Date.now());
  function forgetDecoded() {
    for (const hint of decodedScopes.keys()) if (!dirty.has(hint) && !scans.has(hint)) decodedScopes.delete(hint);
  }
  /** Whether an entry matches any of `scopes`, without testing every scope. */
  function matcher(scopes: Array<Scope | undefined>): (entry: Entry) => boolean {
    if (scopes.length === 0) return () => false;
    const keyOf = options.scopeKey;
    if (!keyOf) return entry => scopes.some(scope => options.matches(entry, scope));
    const unkeyed: Array<Scope | undefined> = [];
    const keyed = new Map<string, Scope[]>();
    for (const scope of scopes) {
      const key = scope === undefined ? undefined : keyOf.scope(scope);
      if (key === undefined) unkeyed.push(scope);
      else { const list = keyed.get(key) ?? []; list.push(scope!); keyed.set(key, list); }
    }
    return entry => unkeyed.some(scope => options.matches(entry, scope))
      || (keyed.get(keyOf.entry(entry))?.some(scope => options.matches(entry, scope)) ?? false);
  }
  function failed(map: typeof failures, id: string) {
    const count = Math.min((map.get(id)?.count ?? 0) + 1, 5);
    map.set(id, { count, retryAt: Date.now() + Math.min(300_000, 30_000 * 2 ** (count - 1)) });
  }
  function dirtyScopes() {
    const now = Date.now();
    return [...dirty].filter(hint => hint !== "*" || !scopeFailures.has(hint))
      .filter(hint => !scans.has(hint) || scopeFailures.has(hint))
      .filter(hint => gate(hint) <= now || scopeFailures.has(hint))
      .map(hint => { try { return decode(hint); } catch { return undefined; } });
  }
  function next() {
    if (!canRun()) return dirty.size > 0 || entries.size > 0 ? Date.now() + 30_000 : null;
    let nextAt: number | null = null;
    const take = (at: number) => { nextAt = nextAt === null ? at : Math.min(nextAt, at); };
    for (const hint of dirty) take(Math.max(earliest, gate(hint), scopeFailures.get(hint)?.retryAt ?? 0));
    const unavailable = matcher(dirtyScopes());
    for (const entry of entries.values()) {
      const at = Math.max(earliest, entry.dueAt, failures.get(entry.id)?.retryAt ?? 0);
      if (nextAt !== null && at >= nextAt) continue;
      if (!unavailable(entry)) take(at);
    }
    return nextAt;
  }
  const worker = coordinator.register(options.queue, {
    retryMs: 30_000,
    pausePassiveMaintenance: true,
    onStop: () => { stopped = true; revision++; options.onStop?.(); },
    onSettled: hints => { revision++; for (const hint of hints ?? ["*"]) {
      dirty.add(hint); versions.set(hint, (versions.get(hint) ?? 0) + 1);
    } },
    run: async signal => {
      revision++; running = true;
      try {
        if (!canRun() || Date.now() < earliest) return;
        for (const [hint, until] of reconstructAfter) {
          if (until <= Date.now()) reconstructAfter.delete(hint);
        }
        const ready = [...dirty].filter(hint => Math.max(gate(hint), scopeFailures.get(hint)?.retryAt ?? 0) <= Date.now());
        if (ready.length === 0 && ![...entries.values()].some(entry => Math.max(entry.dueAt, failures.get(entry.id)?.retryAt ?? 0) <= Date.now())) return;
        earliest = Date.now() + (options.minimumPassIntervalMs ?? 1000);
        try { await options.beforePass?.(); } catch (error) {
          for (const hint of ready) failed(scopeFailures, hint);
          for (const entry of entries.values()) if (entry.dueAt <= Date.now()) failed(failures, entry.id);
          throw error;
        }
        const errors: unknown[] = [];
        const maxScopes = Math.max(1, Math.floor(options.maxScopesPerPass ?? 25));
        const orderedReady = ready.includes("*")
          ? ["*", ...ready.filter(hint => hint !== "*")]
          : ready;
        const requested = orderedReady.slice(0, maxScopes);
        for (const hint of requested) dirty.delete(hint);
        // Entries by scope key for this pass, built on first use, so a keyed
        // scope visits only its own entries when it drops vanished ones.
        let byKey: Map<string, Set<string>> | null = null;
        const indexEntry = (entry: Entry) => {
          if (!byKey || !options.scopeKey) return;
          const key = options.scopeKey.entry(entry);
          const ids = byKey.get(key) ?? new Set<string>();
          ids.add(entry.id); byKey.set(key, ids);
        };
        const entriesIn = (scope: Scope | undefined): Entry[] => {
          const key = scope === undefined ? undefined : options.scopeKey?.scope(scope);
          if (key === undefined) return [...entries.values()];
          if (!byKey) { byKey = new Map(); for (const entry of entries.values()) indexEntry(entry); }
          return [...(byKey.get(key) ?? [])].flatMap(id => entries.get(id) ?? []);
        };
        const scopePassStartedAt = Date.now();
        for (let index = 0; index < requested.length; index++) {
          if (index > 0 && index % 25 === 0) {
            if (options.scopePassBudgetMs !== undefined && Date.now() - scopePassStartedAt >= options.scopePassBudgetMs) {
              for (const hint of requested.slice(index)) dirty.add(hint);
              break;
            }
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          if (signal.aborted || !canRun()) { for (const hint of requested.slice(index)) dirty.add(hint); return; }
          const hint = requested[index];
          let scope: Scope | undefined;
          let decoded = false;
          try {
            scope = decode(hint); decoded = true;
            const scan = scans.get(hint) ?? { version: versions.get(hint) ?? 0, seen: new Set<string>() };
            scans.set(hint, scan);
            const loaded = await options.load(scope, signal);
            const result: { rows: Entry[] | null; complete: boolean; keepUnseen?: boolean } = Array.isArray(loaded)
              ? { rows: loaded, complete: true } : loaded;
            const progressScopes = [...scans].map(([other, progress]) => ({ progress, scope: decode(other) }));
            for (const entry of result.rows ?? []) {
              const pending = entries.get(entry.id);
              entries.set(entry.id, pending && options.mergeEntry ? options.mergeEntry(pending, entry) : entry);
              indexEntry(entry);
              for (const { progress, scope: other } of progressScopes) if (options.matches(entry, other)) progress.seen.add(entry.id);
            }
            if (!result.complete) { dirty.add(hint); continue; }
            if (result.rows !== null && !result.keepUnseen) for (const entry of entriesIn(scope)) if (options.matches(entry, scope) && !scan.seen.has(entry.id)) {
              entries.delete(entry.id); failures.delete(entry.id);
            }
            scans.delete(hint);
            const reconstructionInterval = typeof options.reconstructionIntervalMs === "function"
              ? options.reconstructionIntervalMs(scope) : (options.reconstructionIntervalMs ?? 0);
            if (reconstructionInterval > 0) {
              reconstructAfter.set(hint, Date.now() + reconstructionInterval);
            }
            if ((versions.get(hint) ?? 0) !== scan.version) dirty.add(hint); else versions.delete(hint);
            if (!scope) scopeFailures.clear(); else scopeFailures.delete(hint);
          } catch (error) {
            const retryHint = decoded ? hint : "*";
            if (!decoded) { scans.delete(hint); versions.delete(hint); }
            dirty.add(retryHint); failed(scopeFailures, retryHint); errors.push(error);
          }
        }
        forgetDecoded();
        const unavailable = matcher(dirtyScopes());
        const dueNow = Date.now();
        const due = [...entries.values()].filter(entry => Math.max(entry.dueAt, failures.get(entry.id)?.retryAt ?? 0) <= dueNow)
          .sort((a, b) => (options.priority?.(b) ?? 0) - (options.priority?.(a) ?? 0)
            || a.dueAt - b.dueAt || a.id.localeCompare(b.id));
        const batch = takeCompanyWorkBatch(due, options.batchSize ?? 25, lastCompany, entry => !unavailable(entry));
        lastCompany = batch.lastCompany;
        options.beforeChecks?.(batch.entries);
        const configuredKey = options.concurrentChecks?.key;
        const keysOf = (entry: Entry): readonly string[] => {
          if (!configuredKey) return [""];
          const configured = configuredKey(entry);
          return typeof configured === "string" ? [configured] : configured;
        };
        // An owner may share more than one resource (for example a task and an
        // endpoint). Merge intersecting keys before dispatch so waiting siblings
        // do not occupy the bounded check slots ahead of independent work.
        const parents = batch.entries.map((_, index) => index);
        const root = (index: number): number => {
          while (parents[index] !== index) index = parents[index];
          return index;
        };
        const owners = new Map<string, number>();
        const batchKeys = batch.entries.map(keysOf);
        for (let index = 0; index < batch.entries.length; index++) {
          for (const key of batchKeys[index]!) {
            const previous = owners.get(key);
            if (previous === undefined) owners.set(key, index);
            else parents[root(index)] = root(previous);
          }
        }
        const groups = new Map<number, Entry[]>();
        const groupKeySets = new Map<number, Set<string>>();
        for (let index = 0; index < batch.entries.length; index++) {
          const entry = batch.entries[index]!;
          const key = root(index);
          let group = groups.get(key);
          if (!group) { group = []; groups.set(key, group); }
          group.push(entry);
          let keySet = groupKeySets.get(key);
          if (!keySet) { keySet = new Set(); groupKeySets.set(key, keySet); }
          for (const k of batchKeys[index]!) keySet.add(k);
        }
        const pending = [...groups.values()];
        const groupKeys = [...groupKeySets.values()].map(set => [...set]);
        let nextGroup = 0;
        const admitDueWhileActive = options.concurrentChecks?.admitDueWhileActive === true;
        // Entries owned by this pass (queued in a group or running) and the
        // resource keys they hold. Every batch group reserves its keys until the
        // whole group finishes, so admission can neither overlap a queued
        // sibling nor jump ahead of it. Admission never overlaps either set.
        const owned = new Set(batch.entries.map(entry => entry.id));
        const busyKeys = new Map<string, number>();
        const lastChecked = new Map<string, number>();
        const spacing = options.minimumPassIntervalMs ?? 1000;
        const admission = createAdmissionIndex({
          entries,
          owned,
          busyKeys,
          keysOf,
          readyAtOf: item => Math.max(
            item.dueAt,
            failures.get(item.id)?.retryAt ?? 0,
            (lastChecked.get(item.id) ?? -Infinity) + spacing,
          ),
        });
        for (const keys of groupKeys) admission.reserve(keys);
        let activeChecks = 0;
        const waiters = new Set<() => void>();
        let wakeTimer: ReturnType<typeof setTimeout> | undefined;
        let wakeTimerAt: number | null = null;
        const clearWakeTimer = () => {
          if (wakeTimer !== undefined) {
            clearTimeout(wakeTimer);
            wakeTimer = undefined;
            wakeTimerAt = null;
          }
        };
        const notify = () => {
          clearWakeTimer();
          if (waiters.size === 0) return;
          const pendingWaiters = [...waiters];
          waiters.clear();
          for (const wake of pendingWaiters) wake();
        };
        const armWakeTimer = (wakeAt: number) => {
          if (wakeTimer !== undefined && wakeTimerAt !== null && wakeTimerAt <= wakeAt) return;
          clearWakeTimer();
          wakeTimerAt = wakeAt;
          const delay = Math.max(1, Math.min(MAX_TIMEOUT_MS, wakeAt - Date.now()));
          wakeTimer = setTimeout(() => {
            wakeTimer = undefined;
            wakeTimerAt = null;
            notify();
          }, delay);
        };
        const checkEntry = async (entry: Entry) => {
          try {
            const current = await options.check(entry, signal);
            if (current) entries.set(entry.id, current); else entries.delete(entry.id);
            failures.delete(entry.id);
          } catch (error) { failed(failures, entry.id); errors.push(error); }
          finally {
            lastChecked.set(entry.id, Date.now());
          }
        };
        // Mid-pass settlements mark scopes dirty, but reconstruction waits for
        // the next pass. Admission therefore relies on check() revalidating
        // the entry against durable state, as the option requires.
        const nextAdmission = () => admission.next();
        const waitForChange = (wakeAt: number | null) => {
          if (wakeAt !== null && wakeAt <= Date.now()) return Promise.resolve();
          return new Promise<void>(resolve => {
            const finish = () => {
              waiters.delete(finish);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            waiters.add(finish);
            signal.addEventListener("abort", finish, { once: true });
            if (wakeAt !== null) armWakeTimer(wakeAt);
          });
        };
        const checkGroups = async () => {
          while (!signal.aborted && canRun()) {
            const index = nextGroup++;
            const group = pending[index];
            if (group) {
              activeChecks += 1;
              try {
                for (const entry of group) {
                  if (signal.aborted || !canRun()) return;
                  try { await checkEntry(entry); } finally { owned.delete(entry.id); admission.enqueue(entry.id); }
                }
              } finally { activeChecks -= 1; admission.release(groupKeys[index]!); notify(); }
              continue;
            }
            if (!admitDueWhileActive) return;
            const nextItem = nextAdmission();
            if (nextItem.kind === "candidate") {
              const { candidate, keys } = nextItem;
              owned.add(candidate.id); admission.reserve(keys);
              activeChecks += 1;
              try { await checkEntry(candidate); } finally {
                activeChecks -= 1;
                owned.delete(candidate.id);
                admission.release(keys);
                admission.enqueue(candidate.id);
                notify();
              }
              continue;
            }
            // Nothing is admissible now. Stay available only while another
            // check still holds this pass open; otherwise the pass ends and the
            // coordinator schedules the next saved deadline as usual.
            if (activeChecks === 0) return;
            await waitForChange(nextItem.wakeAt);
          }
        };
        // With admission enabled, spare slots start too: a pass that begins with
        // one slow group must still admit other resources that come due later.
        const workers = pending.length === 0 ? 0
          : admitDueWhileActive ? options.concurrentChecks!.limit
            : Math.min(options.concurrentChecks?.limit ?? 1, pending.length);
        let checks: PromiseSettledResult<void>[];
        try {
          checks = await Promise.allSettled(Array.from({ length: workers }, checkGroups));
        } finally {
          clearWakeTimer();
        }
        for (const result of checks) if (result.status === "rejected") errors.push(result.reason);
        if (errors.length) throw new AggregateError(errors, `${options.queue} could not settle`);
        lastRunFailed = false;
      } catch (error) { lastRunFailed = true; throw error; }
      finally { running = false; revision++; }
    },
    // Retain scopes/deadlines for resume without retaining a settled write's
    // idle hold during drain. The coordinator still fences unresolved XIDs.
    hasPending: async () => canRun() && [...dirty].some(holdsPendingIdle),
    nextRunAt: next,
    nextRunAtOnError: next,
  });
  function invalidate(hint = "*") {
    revision++;
    dirty.add(hint); versions.set(hint, (versions.get(hint) ?? 0) + 1);
    worker.wake();
  }
  return { ...worker,
    reconciliationSnapshot: (): DeadlineReconciliationSnapshot => ({
      revision: `${ownerRevision}:${revision}`,
      reconciled: !stopped && !running && !lastRunFailed && ![...dirty].some(holdsIdle) && scans.size === 0
        && failures.size === 0 && scopeFailures.size === 0,
    }),
    wake() { revision++; worker.wake(); },
    invalidate,
    refresh(hint = "*") {
      reconstructAfter.delete(hint);
      invalidate(hint);
    },
  };
}
