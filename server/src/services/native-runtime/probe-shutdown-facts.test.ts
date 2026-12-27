import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readProbeShutdownFacts } from "./probe-shutdown-facts.js";

const suspend = (facts: Record<string, unknown>) =>
  readProbeShutdownFacts(`runner did not prove durable suspension before checkpoint: ${JSON.stringify(facts)}`);

describe("readProbeShutdownFacts", () => {
  it("says that the Runner ended on its own, with its exit code and its own last notes", () => {
    expect(suspend({ commandStatus: "pending", runnerLifecycle: "ready", connections: 0, runnerExitCode: 1,
      failureCode: "native_runner_process_exited", runnerNotes: ["disconnected provider ingestion failed: provider output exceeded its limit"], timings: {} }))
      .toMatchObject({ step: "suspend", runnerExitCode: 1, failureCode: "native_runner_process_exited",
        runnerNotes: ["disconnected provider ingestion failed provider output exceeded its limit"] });
  });

  it("keeps only known words of a note, whatever a provider put into it", () => {
    const notes = suspend({ timings: {}, runnerNotes: [
      'transport reconnect scheduled: Bearer sk-or-v1-abcdef at https://host.example/v1 for /state/home/me user@example.com {"key":"value"}',
      "authentication failed for token supersecretvalue",
      "provider error: Bearer correct-horse-battery",
      `${"failed ".repeat(58)}abcdefghijklmnopqrstuvwxyzabcdefgh`,
    ] })!.runnerNotes as string[];
    expect(notes.slice(0, 3)).toEqual(["transport reconnect scheduled * at * host * for state *", "authentication failed for *", "provider error *"]);
    expect(notes[3]).toBe(`${"failed ".repeat(58)}*`);
  });

  it("says which error ended the Runner", () => {
    expect(suspend({ timings: {}, runnerNotes: [
      "runner stopped after an error: Codex provider failed: Codex notification named another active turn",
      "runner stopped after an error: Codex provider failed: Codex requested unauthorized tool customer-crm",
    ] })).toMatchObject({ runnerNotes: [
      "runner stopped after an error codex provider failed codex notification named another active turn",
      "runner stopped after an error codex provider failed codex requested unauthorized tool *",
    ] });
  });

  it("says which signal ended the Runner", () => {
    expect(suspend({ runnerExited: true, runnerExitCode: null, runnerSignal: "SIGKILL", timings: {} }))
      .toMatchObject({ runnerExited: true, runnerSignal: "SIGKILL" });
  });

  it("reads each field in its own shape", () => {
    expect(suspend({ commandStatus: "PENDING1", runnerSignal: "secretvalue", failureCode: "Some Text", timings: {} })).toEqual({ step: "suspend", timings: {} });
    expect(suspend({ runnerNotes: ["turn-end provider restart failed: x"], timings: {} })).toMatchObject({ runnerNotes: ["turn end provider restart failed *"] });
  });

  it("reads every note the Runner writes about itself in full", () => {
    const crate = fileURLToPath(new URL("../../../../packages/paperclip-runner/runner/crates/runner-core/src/", import.meta.url));
    const calls = readdirSync(crate, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".rs")).flatMap(file =>
      readFileSync(join(crate, file), "utf8").split(/(?<!fn )\brecord_diagnostic\(/).slice(1));
    // An error's own text can quote a provider, so it is masked and has no fixed words to check.
    const fixed = calls.filter(call => !call.startsWith("error.to_string())"));
    const notes = fixed.map(call => /^\s*(?:format!\(\s*)?"([^"\\]+)"/.exec(call)?.[1]);
    expect(fixed.filter((_call, index) => notes[index] === undefined).map(call => call.slice(0, 80))).toEqual([]);
    expect(notes.length).toBeGreaterThan(20);
    const unread = notes.filter(note => (suspend({ runnerNotes: [note!.replace(/\{[^}]*\}/g, " ").trim()], timings: {} })!.runnerNotes as string[])[0]!.includes("*"));
    expect(unread).toEqual([]);
  });

  it("drops a label that is not text", () => {
    expect(suspend({ failureCode: ["native_runner_failed"], runnerSignal: ["SIGKILL"], timings: {} })).toEqual({ step: "suspend", timings: {} });
  });

  it("ignores every other Runner message", () => {
    expect(readProbeShutdownFacts("provider stderr: something")).toBeNull();
  });
});
