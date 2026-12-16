import { describe, expect, it } from "vitest";
import { readProbeShutdownFacts } from "./probe-shutdown-facts.js";

const suspend = (facts: Record<string, unknown>) =>
  readProbeShutdownFacts(`runner did not prove durable suspension before checkpoint: ${JSON.stringify(facts)}`);

describe("readProbeShutdownFacts", () => {
  it("says that the Runner ended on its own, with its exit code and its own last notes", () => {
    expect(suspend({ commandStatus: "pending", runnerLifecycle: "ready", connections: 0, runnerExitCode: 1,
      failureCode: "native_runner_process_exited", runnerNotes: ["disconnected provider ingestion failed: provider output exceeded its limit"], timings: {} }))
      .toMatchObject({ step: "suspend", runnerExitCode: 1, failureCode: "native_runner_process_exited",
        runnerNotes: ["disconnected provider ingestion failed: provider output exceeded its limit"] });
  });

  it("keeps no value from a note that could be a key, path, address or provider text with one", () => {
    const [note] = suspend({ timings: {}, runnerNotes: [
      'transport reconnect scheduled: Bearer sk-or-v1-abcdef at https://host.example/v1 for /state/home/me user@example.com {"key":"value"} AbCdEfGhIjKlMnOpQrStUvWxYz',
    ] })!.runnerNotes as string[];
    expect(note).toBe("transport reconnect scheduled: Bearer * at * for *");
  });

  it("ignores every other Runner message", () => {
    expect(readProbeShutdownFacts("provider stderr: something")).toBeNull();
  });
});
