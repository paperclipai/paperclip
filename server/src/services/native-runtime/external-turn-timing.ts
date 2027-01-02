export class ExternalTurnTiming {
  readonly checkpoint: { startedAt?: number } = {};
  sessionAppendMs?: number;
  admissionStartedAt?: number;
  admittedAt?: number;
  checkpointSavedAt?: number;
  private inputsStartedAt?: number;
  private inputsReadyAt?: number;

  observeInput<T>(read: () => Promise<T>): () => Promise<T> {
    return () => {
      this.inputsStartedAt ??= performance.now();
      const pending = read();
      void pending.then(() => { this.inputsReadyAt = performance.now(); }, () => {});
      return pending;
    };
  }

  attributes(dispatchAppendMs: number) {
    const fields: Record<string, number> = {};
    const duration = (key: string, start?: number, end?: number) => {
      if (start !== undefined && end !== undefined && end >= start) fields[key] = Math.round(end - start);
    };
    duration("sessionAdmissionMs", this.admissionStartedAt, this.admittedAt);
    duration("initialSnapshotMs", this.admittedAt, this.checkpoint.startedAt);
    duration("initialCheckpointMs", this.checkpoint.startedAt, this.checkpointSavedAt);
    duration("checkpointToInputsMs", this.checkpointSavedAt, this.inputsStartedAt);
    duration("firstTurnInputsMs", this.inputsStartedAt, this.inputsReadyAt);
    duration("sessionAppendMs", 0, this.sessionAppendMs);
    duration("dispatchAppendMs", 0, dispatchAppendMs);
    return fields;
  }
}
