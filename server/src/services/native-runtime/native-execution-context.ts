import { randomUUID } from "node:crypto";
import type { PluginEnvironmentTaskExecutionContext } from "@paperclipai/plugin-sdk";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";

export interface NativeExecutionContextLeaseBinding {
  remainingMs(): number;
  onRenewed(listener: () => void): () => void;
}

export class NativeExecutionContext {
  readonly id = randomUUID();
  readonly signal: AbortSignal;
  readonly execution: NativeExecutionInput;
  #stageDeadlineAtMs: number;
  #deadlineAtMs = 0;
  #abort = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;
  #leaseRenewal?: NativeExecutionContextLeaseBinding;
  #unsubscribeLeaseRenewal?: () => void;
  #calls = new Set<object>();
  #waiters = new Set<() => void>();
  #finishWaiters = new Set<() => void>();
  #deadlineWaiters = new Set<() => void>();
  #finished = false;
  #target?: string;
  #transport?: Promise<PluginEnvironmentTaskExecutionContext["transport"]>;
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
      this.#attachLeaseRenewal(options.leaseRenewal);
      this.#applyLeaseWindow(now, options.leaseRenewal.remainingMs(), true);
    } else if (options?.initialLeaseWindowMs !== undefined) {
      this.#applyLeaseWindow(now, options.initialLeaseWindowMs, true);
    } else {
      this.#deadlineAtMs = this.#stageDeadlineAtMs;
      this.#scheduleTimer(now);
    }
  }

  get stageDeadlineAtMs(): number { return this.#stageDeadlineAtMs; }
  get deadlineAtMs(): number { return this.#deadlineAtMs; }

  bindLeaseRenewal(leaseRenewal: NativeExecutionContextLeaseBinding): void {
    if (this.#finished || this.signal.aborted) return;
    this.#attachLeaseRenewal(leaseRenewal);
    this.#applyLeaseWindow(Date.now(), leaseRenewal.remainingMs(), true);
  }

  #attachLeaseRenewal(leaseRenewal: NativeExecutionContextLeaseBinding): void {
    this.#unsubscribeLeaseRenewal?.();
    this.#leaseRenewal = leaseRenewal;
    this.#unsubscribeLeaseRenewal = leaseRenewal.onRenewed(() => {
      if (this.#finished || this.signal.aborted || !this.#leaseRenewal) return;
      this.#applyLeaseWindow(Date.now(), this.#leaseRenewal.remainingMs(), false);
    });
  }

  #applyLeaseWindow(now: number, rawLeaseMs: number, allowShrink: boolean): void {
    const leaseMs = Math.max(0, Math.floor(rawLeaseMs));
    const nextDeadline = Math.min(this.#stageDeadlineAtMs, now + leaseMs);
    if (!allowShrink && nextDeadline <= this.#deadlineAtMs) return;
    const advanced = nextDeadline > this.#deadlineAtMs;
    this.#deadlineAtMs = nextDeadline;
    if (advanced) {
      for (const notify of this.#deadlineWaiters) notify();
    }
    this.#scheduleTimer(now);
  }

  #scheduleTimer(now = Date.now()): void {
    clearTimeout(this.#timer);
    if (this.#finished || this.signal.aborted) return;
    const remaining = this.#deadlineAtMs - now;
    if (remaining <= 0) {
      this.abort(new Error("native_execution_startup_expired"));
      return;
    }
    this.#timer = setTimeout(() => {
      if (this.#finished || this.signal.aborted) return;
      const tickNow = Date.now();
      if (tickNow >= this.#deadlineAtMs) {
        this.abort(new Error("native_execution_startup_expired"));
        return;
      }
      this.#scheduleTimer(tickNow);
    }, remaining);
    this.#timer.unref?.();
  }

  /** Refresh the startup expiration timer after completing pre-attach recovery (for example released runner registration). */
  extendDeadline(timeoutMs: number): void {
    if (this.#finished || this.signal.aborted) return;
    clearTimeout(this.#timer);
    const now = Date.now();
    const nextTimeoutMs = Math.max(0, Math.floor(timeoutMs));
    this.#stageDeadlineAtMs = now + nextTimeoutMs;
    if (nextTimeoutMs === 0) {
      this.#deadlineAtMs = now;
      this.abort(new Error("native_execution_startup_expired"));
      return;
    }
    if (this.#leaseRenewal) {
      this.#applyLeaseWindow(now, this.#leaseRenewal.remainingMs(), true);
      return;
    }
    const advanced = this.#stageDeadlineAtMs > this.#deadlineAtMs;
    this.#deadlineAtMs = this.#stageDeadlineAtMs;
    if (advanced) {
      for (const notify of this.#deadlineWaiters) notify();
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
    if (Date.now() >= this.#deadlineAtMs) {
      this.abort(new Error("native_execution_startup_expired"));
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let complete!: () => void;
    let reschedule!: () => void;
    try {
      await Promise.race([
        new Promise<void>(resolve => { complete = resolve; this.#waiters.add(complete); }),
        new Promise<void>(resolve => {
          const arm = () => {
            clearTimeout(timer);
            const remaining = this.deadlineAtMs - Date.now();
            if (remaining <= 0) { resolve(); return; }
            timer = setTimeout(arm, remaining);
          };
          reschedule = arm;
          this.#deadlineWaiters.add(reschedule);
          arm();
        }),
      ]);
      return !this.pending;
    } finally {
      clearTimeout(timer);
      this.#waiters.delete(complete);
      this.#deadlineWaiters.delete(reschedule);
    }
  }

  abort(reason: Error): void {
    clearTimeout(this.#timer);
    this.#unsubscribeLeaseRenewal?.();
    this.#unsubscribeLeaseRenewal = undefined;
    this.#deadlineWaiters.clear();
    this.#abort.abort(reason);
  }

  finish(): void {
    clearTimeout(this.#timer);
    this.#unsubscribeLeaseRenewal?.();
    this.#unsubscribeLeaseRenewal = undefined;
    this.#deadlineWaiters.clear();
    this.#finished = true;
    this.#transport = undefined;
    for (const finish of this.#finishWaiters) finish();
    this.#finishWaiters.clear();
  }
}
