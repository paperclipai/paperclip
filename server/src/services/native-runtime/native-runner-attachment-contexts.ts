import type { NativeRunnerAttachmentContext } from "./native-runner-execution-driver.js";

const MAX_SCOPE_ATTACHMENT_CONTEXTS = 4;

/**
 * Stores run-scoped registration callbacks (`checkpoint`, `trace`, `onLog`) keyed
 * by session scope and runId so an in-process warm transport retains access to the
 * newly attached run's context even after that run returns and waits idle.
 */
export class NativeRunnerAttachmentRegistry {
  readonly #byScope = new Map<string, Map<string, NativeRunnerAttachmentContext>>();

  set(scope: string, runId: string, context: NativeRunnerAttachmentContext): void {
    let byRun = this.#byScope.get(scope);
    if (!byRun) {
      byRun = new Map();
      this.#byScope.set(scope, byRun);
    }
    byRun.set(runId, context);
    while (byRun.size > MAX_SCOPE_ATTACHMENT_CONTEXTS) {
      const oldestRunId = byRun.keys().next().value;
      if (!oldestRunId) break;
      byRun.delete(oldestRunId);
    }
  }

  get(scope: string, runId: string): NativeRunnerAttachmentContext | undefined {
    return this.#byScope.get(scope)?.get(runId);
  }

  clearScope(scope: string): void {
    this.#byScope.delete(scope);
  }
}
