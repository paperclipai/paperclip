import type { PhotonRecoveryEvent } from "./recovery-transport.js";
import type {
  GrpcAdvancedIMessage,
  LiveEvent,
  TypedEventStream,
} from "@photon-ai/advanced-imessage";
import { PhotonError } from "./cloud.js";
import { PhotonState } from "./state.js";

export type PhotonFailureResponsibility = { kind: "recorded" } | { kind: "obsolete" } | { kind: "retired-local" };
/** Only the receiver close owner supplies this after all physical joins succeed. */
export type PhotonFailureCleanup = { localClosed: true };

interface Checkpoint {
  schema: 1;
  lineId: string;
  sequence: number;
}
export interface PhotonReceiverOptions {
  client: GrpcAdvancedIMessage;
  state: PhotonState;
  lineId: string;
  intakeAfter: number;
  allocation?: "dedicated" | "shared";
  catchUp?(sequence?: number): TypedEventStream<PhotonRecoveryEvent>;
  /** Renewal verifies both the selected identity and the current endpoint lease. */
  assertOwned(): Promise<void>;
  admit(event: LiveEvent): Promise<void>;
  failure(error: unknown, cleanup?: PhotonFailureCleanup): Promise<void | PhotonFailureResponsibility>;
  /** Production persists the cursor under the same transaction as its lease fence. */
  commitCheckpoint?(sequence: number): Promise<void>;
}

/** Live streams wake a serialized catch-up reader. Only that complete event log
 * advances the checkpoint, so cross-stream ordering can never skip an event. */
export class PhotonReceiver {
  private stopped = false;
  private streams: Array<TypedEventStream<LiveEvent>> = [];
  private running?: Promise<void>;
  private closing?: Promise<void>;
  private readonly consumers: Promise<void>[] = [];
  private readonly reads = new Set<Promise<void>>();
  private readonly closeFailures = new Map<object, unknown>();
  private readonly failureDebt = new Map<unknown, unknown>();
  private requested = false;
  private catchUpStream?: TypedEventStream<PhotonRecoveryEvent>;
  private timer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly options: PhotonReceiverOptions) {}
  start(): void {
    if (this.stopped || this.timer) return;
    const { client } = this.options;
    this.streams = [
      client.messages.subscribeEvents(),
      client.chats.subscribeEvents(),
      ...(this.options.allocation === "shared" ? [] : [client.groups.subscribeEvents()]),
      client.polls.subscribeEvents(),
    ];
    for (const stream of this.streams) {
      const consumer = (async () => {
        try {
          for await (const _event of stream) {
            if (this.stopped) break;
            this.request();
          }
          if (!this.stopped)
            await this.report(
              new PhotonError("network", "Photon event stream disconnected"),
            );
        } catch (error) {
          if (!this.stopped) await this.report(error);
        }
      })();
      this.consumers.push(consumer);
      void consumer.catch(() => {});
    }
    this.timer = setInterval(() => this.request(), 15_000);
    this.timer.unref();
    this.request();
  }
  private request(): void {
    if (this.closing || (this.stopped && this.failureDebt.size === 0)) return;
    this.requested = true;
    if (this.running) return;
    this.running = (async () => {
      if (this.stopped) {
        // The existing reader cadence owns reporting recovery, never new
        // intake, until the current callback durably accepts responsibility.
        this.requested = false;
        await this.retryFailureDebt();
        if (this.failureDebt.size === 0 && this.timer) clearInterval(this.timer);
        return;
      }
      while (this.requested && !this.stopped) {
        this.requested = false;
        await this.catchUp();
      }
    })()
      .catch(async (error) => {
        if (error instanceof PhotonError && error.code === "attachment_not_ready") {
          // Transient readiness wait (attachment still uploading or prompt/poll
          // publication still in flight). Leave the checkpoint unchanged, keep
          // the receiver alive, and schedule a short retry.
          if (!this.stopped && !this.closing && !this.retryTimer) {
            this.retryTimer = setTimeout(() => {
              this.retryTimer = undefined;
              this.request();
            }, 2_000);
            this.retryTimer.unref();
          }
          return;
        }
        if (!this.stopped) await this.report(error);
      })
      .finally(() => {
        this.running = undefined;
      });
  }
  /** Exposed for deterministic recovery tests, never an external route. */
  catchUp(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const reading = this.catchUpOwned(); this.reads.add(reading);
    void reading.finally(() => this.reads.delete(reading)).catch(() => {});
    return reading;
  }
  private async catchUpOwned(): Promise<void> {
    const { state, lineId, client, assertOwned, admit, intakeAfter } =
      this.options;
    await assertOwned();
    const original = await state.read<Checkpoint>("checkpoint");
    if (!original && (await state.read("receiver-initialized")))
      throw new PhotonError(
        "history_gap",
        "Photon receiver checkpoint is missing; operator recovery is required",
      );
    if (
      original &&
      (original.schema !== 1 ||
        original.lineId !== lineId ||
        !Number.isSafeInteger(original.sequence) ||
        original.sequence < 0)
    )
      throw new PhotonError(
        "history_gap",
        "Photon checkpoint is invalid; operator recovery is required",
      );
    const shared = this.options.allocation === "shared";
    let sequence = original?.sequence;
    let batchEvents = 0;
    if (this.stopped) return;
    const stream =
      this.options.catchUp?.(sequence) ?? client.events.catchUp(sequence);
    this.catchUpStream = stream;
    let completed = false;
    try {
      for await (const event of stream) {
        if (this.stopped) return;
        await assertOwned();
        if (this.stopped) return;
        if (event.type === "catchup.complete") {
          if (
            !Number.isSafeInteger(event.headSequence) ||
            event.headSequence < 0 ||
            (sequence !== undefined && (shared ? event.headSequence < sequence : event.headSequence !== sequence))
          )
            throw new PhotonError(
              "history_gap",
              "Photon history has a gap or reset; operator recovery is required",
            );
          // Shared gateway replay is project-filtered: sequence numbers are
          // increasing but not adjacent (the first live project event may be
          // > 1 billion). A complete replay barrier covers the filtered tail.
          // Commit shared batches only here, after every admission succeeds;
          // malformed ordering or interrupted replay keeps the previous cursor.
          sequence = shared ? event.headSequence : sequence ?? event.headSequence;
          await this.checkpoint(sequence);
          completed = true;
          break;
        }
        if (!Number.isSafeInteger(event.sequence) || event.sequence < 1)
          throw new PhotonError(
            "history_gap",
            "Photon returned an invalid event sequence",
          );
        if (++batchEvents > 100_000)
          throw new PhotonError("history_gap", "Photon replay exceeds the supported recovery window");
        if (shared && sequence !== undefined && event.sequence < sequence && event.sequence > (original?.sequence ?? -1))
          throw new PhotonError("history_gap", "Photon replay arrived out of order; the saved cursor was retained");
        if (sequence !== undefined && event.sequence <= sequence) continue;
        if (!shared && sequence !== undefined && event.sequence !== sequence + 1)
          throw new PhotonError(
            "history_gap",
            "Photon event history is incomplete; operator recovery is required",
          );
        // On the first connection, the server may retain only a tail of history.
        // Establish that boundary explicitly; it is never allowed after a cursor.
        sequence ??= event.sequence - 1;
        if (event.type !== "photon.ignored") {
          const occurredAt = new Date(event.occurredAt).getTime();
          if (!Number.isFinite(occurredAt))
            throw new PhotonError(
              "invalid_response",
              "Photon event timestamp is invalid",
            );
          // Membership must reach the normal fenced control-state owner even
          // when message/poll history predates the useful-intake boundary.
          if (event.type === "group.changed" || occurredAt >= intakeAfter)
            await admit(event);
        }
        // admission must durably store or classify even irrelevant events.
        if (!shared) await this.checkpoint(event.sequence);
        sequence = event.sequence;
      }
      if (!completed && !this.stopped)
        throw new PhotonError(
          "network",
          "Photon catch-up ended before its checkpoint barrier",
        );
    } finally {
      await this.closeStream(stream);
      if (this.catchUpStream === stream) this.catchUpStream = undefined;
    }
  }
  private async checkpoint(sequence: number): Promise<void> {
    await this.options.assertOwned();
    if (this.options.commitCheckpoint)
      return this.options.commitCheckpoint(sequence);
    await writePhotonCheckpoint(
      this.options.state,
      this.options.lineId,
      sequence,
    );
  }

  private async report(error: unknown): Promise<void> {
    try {
      const receipt = await this.options.failure(error);
      if (receipt?.kind !== "recorded") throw new Error("Photon failure responsibility was not recorded by the current owner");
    }
    catch (reportingError) {
      // Preserve the original error and pause intake. Keep the existing
      // reader interval solely for serialized reporting retry: persistence
      // recovery must not depend on somebody else calling close().
      this.failureDebt.set(error, reportingError);
      this.stopped = true;
      this.requested = false;
    }
  }
  private async retryFailureDebt(localClosed = false): Promise<void> {
    for (const [error] of this.failureDebt) {
      try {
        const receipt = await this.options.failure(error, localClosed ? { localClosed: true } : undefined);
        if (receipt?.kind === "recorded" || localClosed && receipt?.kind === "retired-local") this.failureDebt.delete(error);
        // A void/stale callback is not proof that current responsibility was
        // durably accepted. Keep the original debt for explicit owner repair.
      } catch (reportingError) { this.failureDebt.set(error, reportingError); }
    }
  }
  private async closeStream(stream: { close(): Promise<void> }): Promise<void> {
    try { await stream.close(); this.closeFailures.delete(stream); }
    catch (error) { this.closeFailures.set(stream, error); throw error; }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const closing = this.closeOwned(); this.closing = closing;
    void closing.catch(() => { if (this.closing === closing) this.closing = undefined; });
    return closing;
  }
  private async closeOwned(): Promise<void> {
    this.stopped = true; this.requested = false;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const streams = [...this.streams, ...(this.catchUpStream ? [this.catchUpStream] : [])];
    const closed = await Promise.allSettled([
      ...streams.map(stream => this.closeStream(stream)),
      Promise.resolve().then(() => this.options.client.close()),
    ]);
    const joined = await Promise.allSettled([...this.consumers, ...this.reads, ...(this.running ? [this.running] : [])]);
    // Retirement responsibility is distinct from a current receive/reporting
    // receipt, and can settle debt only after these actual owned joins.
    await this.retryFailureDebt(closed.every(result => result.status === "fulfilled")
      && joined.every(result => result.status === "fulfilled") && this.closeFailures.size === 0);
    const errors = [...new Set([
      ...this.closeFailures.values(),
      ...[...this.failureDebt].map(([error, reportingError]) => new AggregateError([error, reportingError], "Photon failure responsibility remains unconfirmed")),
      ...closed.flatMap(result => result.status === "rejected" ? [result.reason] : []),
      ...joined.flatMap(result => result.status === "rejected" ? [result.reason] : []),
    ])];
    if (errors.length) throw new AggregateError(errors, "Photon receiver shutdown remains unconfirmed");
  }
}

export async function writePhotonCheckpoint(
  state: PhotonState,
  lineId: string,
  sequence: number,
): Promise<void> {
  await state.update<Checkpoint>("checkpoint", (current) => {
    if (current && (current.lineId !== lineId || current.sequence > sequence))
      throw new PhotonError(
        "history_gap",
        "Photon checkpoint ownership changed",
      );
    return { schema: 1, lineId, sequence };
  });
  await state.update(
    "receiver-initialized",
    (current) => current ?? { schema: 1, lineId },
  );
}
