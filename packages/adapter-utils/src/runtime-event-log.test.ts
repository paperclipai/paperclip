import { describe, expect, it } from "vitest";
import { createRuntimeEventForwardingLog } from "./runtime-event-log.js";

const extract = (line: string) => [{ eventType: "line", message: line, payload: { length: line.length } }];

describe("createRuntimeEventForwardingLog", () => {
  it("passes onLog through untouched when there is no onEvent sink", async () => {
    const onLog = async () => {};
    const forwarder = createRuntimeEventForwardingLog(onLog, undefined, extract);
    expect(forwarder.log).toBe(onLog);
    await expect(forwarder.flush()).resolves.toBeUndefined();
  });

  it("buffers chunks into complete stdout lines and flushes a trailing partial line", async () => {
    const raw: string[] = [];
    const events: Array<{ eventType: string; message?: string; stream?: string }> = [];
    const forwarder = createRuntimeEventForwardingLog(
      async (_stream, chunk) => {
        raw.push(chunk);
      },
      async (event) => {
        events.push(event);
      },
      extract,
    );
    await forwarder.log("stdout", "first\nsec");
    await forwarder.log("stdout", "ond\n\n  \nthird");
    expect(events.map((event) => event.message)).toEqual(["first", "second"]);
    await forwarder.flush();
    expect(events.map((event) => event.message)).toEqual(["first", "second", "third"]);
    expect(events.every((event) => event.stream === "stdout")).toBe(true);
    expect(raw.join("")).toBe("first\nsecond\n\n  \nthird");
  });

  it("does not map stderr to events", async () => {
    const events: unknown[] = [];
    const forwarder = createRuntimeEventForwardingLog(
      async () => {},
      async (event) => {
        events.push(event);
      },
      extract,
    );
    await forwarder.log("stderr", "oops\n");
    await forwarder.flush();
    expect(events).toEqual([]);
  });
});
