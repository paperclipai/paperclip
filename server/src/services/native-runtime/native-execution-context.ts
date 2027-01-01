import { randomUUID } from "node:crypto";
import type { PluginEnvironmentTaskExecutionContext } from "@paperclipai/plugin-sdk";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";

export interface NativeExecutionContextLeaseBinding {
  remainingMs(): number;
  onRenewed?(listener: () => void): () => void;
}

export class NativeExecutionContext {
  readonly id = randomUUID();
  readonly signal: AbortSignal;
  readonly execution: NativeExecutionInput;
  #stageDeadlineAtMs: number;
  #deadlineAtMs: number;
  #abort = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;
  #leaseRenewal?: NativeExecutionContextLeaseBinding;
  #unsubscribeLeaseRenewal?: () => void;
  #sampledLeaseAtMs = 0;
  #sampledLeaseRemainingMs = 0;
  #calls = new Set<object>();
  #waiters = new Set<() => void>();
  #finishWaiters = new Set<() => void>();
  #transport?: Promise<PluginEnvironmentTaskExecutionContext["transport"]>;
  #target?: string;
  #finished = false;
  #nativeLease?: { bootId: string; leaseOwner: string; generation: number };
  pluginSupported = false;

  constructor(
    execution: NativeExecutionInput,
    timeoutMs: number,
    options?: {
      initialLeaseWindowMs?: number;
      leaseRenewal?: NativeExecutionContextLeaseBinding;
    },
  ) {
    this.execution = execution;
    this.signal = this.#abort.signal;
    const now = Date.now();
    const stageMs = Math.max(0, Math.floor(timeoutMs));
    this.#stageDeadlineAtMs = now + stageMs;
    if (options?.leaseRenewal) {
      const leaseMs = Math.max(0, Math.floor(options.leaseRenewal.remainingMs()));
      this.#deadlineAtMs = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
      this.#sampledLeaseAtMs = now;
      this.#sampledLeaseRemainingMs = leaseMs;
      this.#attachLeaseRenewal(options.leaseRenewal);
    } else if (options?.initialLeaseWindowMs !== undefined) {
      const leaseMs = Math.max(0, Math.floor(options.initialLeaseWindowMs));
      this.#deadlineAtMs = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    } else {
      this.#deadlineAtMs = this.#stageDeadlineAtMs;
    }
    this.#scheduleTimer(now);
  }

  get stageDeadlineAtMs(): number { return this.#stageDeadlineAtMs; }
  get deadlineAtMs(): number { return this.#deadlineAtMs; }

  bindLeaseRenewal(leaseRenewal: NativeExecutionContextLeaseBinding): void {
    if (this.#finished || this.signal.aborted) return;
    this.#attachLeaseRenewal(leaseRenewal);
    const now = Date.now();
    const leaseMs = Math.max(0, Math.floor(leaseRenewal.remainingMs()));
    this.#sampledLeaseAtMs = now;
    this.#sampledLeaseRemainingMs = leaseMs;
    const nextDeadline = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    if (nextDeadline > this.#deadlineAtMs) {
      this.#deadlineAtMs = nextDeadline;
      this.#scheduleTimer(now);
    } else if (typeof leaseRenewal.onRenewed !== "function" && this.#deadlineAtMs < this.#stageDeadlineAtMs) {
      this.#scheduleTimer(now);
    }
  }

  #attachLeaseRenewal(leaseRenewal: NativeExecutionContextLeaseBinding): void {
    this.#unsubscribeLeaseRenewal?.();
    this.#unsubscribeLeaseRenewal = undefined;
    this.#leaseRenewal = leaseRenewal;
    if (typeof leaseRenewal.onRenewed === "function") {
      this.#unsubscribeLeaseRenewal = leaseRenewal.onRenewed(() => {
        this.#onLeaseRenewed();
      });
    }
  }

  #onLeaseRenewed(): void {
    if (this.#finished || this.signal.aborted || !this.#leaseRenewal) return;
    const now = Date.now();
    const leaseMs = Math.max(0, Math.floor(this.#leaseRenewal.remainingMs()));
    const nextDeadline = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    if (nextDeadline <= this.#deadlineAtMs) return;
    this.#deadlineAtMs = nextDeadline;
    this.#sampledLeaseAtMs = now;
    this.#sampledLeaseRemainingMs = leaseMs;
    this.#scheduleTimer(now);
  }

  #tryAdvanceFromLease(now: number): void {
    if (
      this.#finished ||
      this.signal.aborted ||
      !this.#leaseRenewal ||
      typeof this.#leaseRenewal.onRenewed === "function" ||
      this.#deadlineAtMs >= this.#stageDeadlineAtMs
    ) {
      return;
    }
    const leaseMs = Math.max(0, Math.floor(this.#leaseRenewal.remainingMs()));
    const renewed =
      now > this.#sampledLeaseAtMs &&
      leaseMs !== this.#sampledLeaseRemainingMs &&
      now + leaseMs > this.#deadlineAtMs;
    if (!renewed) return;
    this.#deadlineAtMs = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    this.#sampledLeaseAtMs = now;
    this.#sampledLeaseRemainingMs = leaseMs;
  }

  #scheduleTimer(now = Date.now()): void {
    clearTimeout(this.#timer);
    if (this.#finished || this.signal.aborted) return;
    const remaining = this.#deadlineAtMs - now;
    if (remaining <= 0) {
      this.abort(new Error("native_execution_startup_expired"));
      return;
    }
    const needsFallbackPoll = Boolean(
      this.#leaseRenewal &&
        typeof this.#leaseRenewal.onRenewed !== "function" &&
        this.#deadlineAtMs < this.#stageDeadlineAtMs &&
        remaining > 1,
    );
    const delayMs = needsFallbackPoll ? Math.max(1, Math.floor(remaining / 2)) : remaining;
    this.#timer = setTimeout(() => {
      if (this.#finished || this.signal.aborted) return;
      const tickNow = Date.now();
      this.#tryAdvanceFromLease(tickNow);
      if (tickNow >= this.#deadlineAtMs) {
        this.abort(new Error("native_execution_startup_expired"));
        return;
      }
      this.#scheduleTimer(tickNow);
    }, delayMs);
    this.#timer.unref?.();
  }

  /** Refresh the startup expiration timer after completing pre-attach recovery (for example released runner registration). */
  extendDeadline(timeoutMs: number): void {
    if (this.#finished || this.signal.aborted) return;
    clearTimeout(this.#timer);
    const now = Date.now();
    const nextTimeoutMs = Math.max(0, Math.floor(timeoutMs));
    this.#stageDeadlineAtMs = now + nextTimeoutMs;
    if (this.#leaseRenewal) {
      const leaseMs = Math.max(0, Math.floor(this.#leaseRenewal.remainingMs()));
      this.#sampledLeaseAtMs = now;
      this.#sampledLeaseRemainingMs = leaseMs;
      this.#deadlineAtMs = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    } else {
      this.#deadlineAtMs = this.#stageDeadlineAtMs;
    }
    if (nextTimeoutMs === 0 || this.#deadlineAtMs <= now) {
      this.abort(new Error("native_execution_startup_expired"));
      return;
    }
    this.#scheduleTimer(now);
  }

  get active(): boolean { return !this.#finished; }
  get pending(): boolean { return this.#calls.size > 0; }

  onFinish(listener: () => void): () => void {
    if (this.#finished) {
      listener();
      return () => {};
    }
    this.#finishWaiters.add(listener);
    return () => {
      this.#finishWaiters.delete(listener);
    };
  }

  assertOpen(): void {
    if (this.#finished) throw new Error("native_execution_startup_completed");
    const now = Date.now();
    if (now >= this.#deadlineAtMs) {
      this.#tryAdvanceFromLease(now);
      if (now >= this.#deadlineAtMs) {
        this.abort(new Error("native_execution_startup_expired"));
      }
    }
    this.signal.throwIfAborted();
  }

  assertScope(scope: { companyId: string; agentId: string; runId: string }): void {
    const binding = this.execution.binding;
    if (scope.companyId !== binding.companyId || scope.agentId !== binding.agentId || scope.runId !== binding.runId) {
      throw new Error("native_execution_context_scope_mismatch");
    }
    this.assertOpen();
  }

  /** Bind only the coordinator lease actually acquired by this execution. */
  bindNativeLease(owner: { bootId: string; leaseOwner: string; generation: number }): void {
    this.assertOpen();
    if (this.#nativeLease) { this.assertNativeLease(owner); return; }
    this.#nativeLease = { ...owner };
  }

  assertNativeLease(owner: { bootId: string; leaseOwner: string; generation: number }): void {
    this.assertOpen();
    if (!this.#nativeLease || this.#nativeLease.bootId !== owner.bootId || this.#nativeLease.leaseOwner !== owner.leaseOwner ||
        this.#nativeLease.generation !== owner.generation) throw new Error("native_execution_context_owner_changed");
  }

  async wait<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen();
    let remove = () => {};
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => { this.assertOpen(); return operation(); }),
        new Promise<never>((_resolve, reject) => {
          const abort = () => reject(this.signal.reason);
          const finish = () => reject(new Error("native_execution_startup_completed"));
          this.#finishWaiters.add(finish);
          this.signal.addEventListener("abort", abort, { once: true });
          remove = () => {
            this.signal.removeEventListener("abort", abort);
            this.#finishWaiters.delete(finish);
          };
        }),
      ]);
      this.assertOpen();
      return value;
    } finally { remove(); }
  }

  async projection(target: { pluginId: string; leaseId: string; taskId: string; environmentId: string },
    resolve: () => Promise<PluginEnvironmentTaskExecutionContext["transport"]>): Promise<PluginEnvironmentTaskExecutionContext> {
    this.assertOpen();
    const key = JSON.stringify([target.pluginId, target.leaseId, target.taskId, target.environmentId]);
    if (this.#target !== undefined && this.#target !== key) throw new Error("native_execution_context_target_changed");
    this.#target = key;
    this.#transport ??= resolve();
    const transport = await this.wait(() => this.#transport!);
    this.assertOpen();
    return { id: this.id, deadlineAtMs: this.deadlineAtMs, transport };
  }

  trackWorker(): () => void {
    this.assertOpen();
    const call = {};
    this.#calls.add(call);
    return () => {
      this.#calls.delete(call);
      if (!this.#calls.size) for (const waiter of this.#waiters) waiter();
    };
  }

  async drain(): Promise<boolean> {
    if (!this.pending) return true;
    let timer: ReturnType<typeof setTimeout> | undefined, complete!: () => void;
    try {
      await Promise.race([
        new Promise<void>(resolve => { complete = resolve; this.#waiters.add(complete); }),
        new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, this.deadlineAtMs - Date.now())); }),
      ]);
      return !this.pending;
    } finally { clearTimeout(timer); this.#waiters.delete(complete); }
  }

  abort(reason: Error): void {
    clearTimeout(this.#timer);
    this.#unsubscribeLeaseRenewal?.();
    this.#unsubscribeLeaseRenewal = undefined;
    this.#abort.abort(reason);
  }

  finish(): void {
    clearTimeout(this.#timer);
    this.#unsubscribeLeaseRenewal?.();
    this.#unsubscribeLeaseRenewal = undefined;
    this.#finished = true;
    this.#transport = undefined;
    for (const finish of this.#finishWaiters) finish();
    this.#finishWaiters.clear();
  }
}
