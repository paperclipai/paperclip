import type { AdapterExecutionContext, AdapterRuntimeEvent } from "./types.js";

type RuntimeEventExtractor = (line: string) => Array<Pick<AdapterRuntimeEvent, "eventType" | "message" | "payload">>;

export function createRuntimeEventForwardingLog(
  onLog: AdapterExecutionContext["onLog"],
  onEvent: AdapterExecutionContext["onEvent"],
  extractEvents: RuntimeEventExtractor,
): { log: AdapterExecutionContext["onLog"]; flush: () => Promise<void> } {
  if (!onEvent) return { log: onLog, flush: async () => {} };
  let buffer = "";
  const emitLine = async (raw: string): Promise<void> => {
    const line = raw.trim();
    if (!line) return;
    for (const event of extractEvents(line)) {
      await onEvent({ eventType: event.eventType, stream: "stdout", message: event.message, payload: event.payload });
    }
  };
  return {
    log: async (stream, chunk) => {
      await onLog(stream, chunk);
      if (stream !== "stdout") return;
      buffer += chunk;
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        await emitLine(line);
      }
    },
    flush: async () => {
      const remaining = buffer;
      buffer = "";
      await emitLine(remaining);
    },
  };
}
