import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-driver-values.js";
import { authorizedToolSetForProvider, rejectedInitialCatalogCommand, waitForRunnerCommand } from "./runnerd-codex-transport.js";

const identity = {
  runnerInstanceId: "runner-1", environmentLeaseId: "environment-1", runId: "00000000-0000-4000-8000-000000000001",
  normalizedSessionId: "session-1", turnId: "turn-1", itemId: "item-1",
};
const options = { identity, expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"a".repeat(64)}` };
const reserved = ["get_identity", "paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]
  .map(name => ({ name, description: "Required", inputSchema: {} }));
const direct = Array.from({ length: 60 }, (_, i) => ({ name: `direct_${i}`, description: "a".repeat(1000), inputSchema: {} }));
const catalog = (tools: typeof direct) => authorizedToolSetForProvider("aws_agentcore", [...reserved, ...tools, ...codexSemanticToolSpecs()]);
const authorizedTools = catalog(direct);
const rejection = { code: "command_execution_failed", classification: "initial_tool_catalog_capacity" };

async function failure(input: {
  commandId: string; controllerSeq: number; type: string; status: string; result?: unknown; payload: unknown;
}) {
  try {
    await waitForRunnerCommand({ type: input.type, deadline: Date.now() + 1000, abortOnClose: true,
      identity, isClosed: () => false, throwIfFailed: () => {}, command: () => input,
      runnerHasExited: async () => false, failureCode: () => "startup_failed" });
  } catch (error) {
    return error;
  }
  throw new Error("Expected command rejection");
}

it("requires a first-command receipt from the transport and the same rejected launch and catalog", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "catalog-rejection-"));
  const core = new DurablePrpControlPlane({ ...options, stateDirectory: directory });
  try {
    const command = core.queueCommand("run.prepare", { provider: { kind: "aws_agentcore" }, authorizedTools });
    const result = { commandId: command.commandId, controllerSeq: command.controllerSeq, status: "failed",
      commandType: command.type, result: rejection };
    const receipt = { ...command, status: "failed", result };
    const error = await failure(receipt);
    const read = (cause: unknown) => rejectedInitialCatalogCommand(cause, identity, { direct, reserved });
    expect(read(error)).toBe(command.commandId);
    expect(rejectedInitialCatalogCommand(error, identity, { direct: direct.slice(1), reserved })).toBeNull();
    expect(rejectedInitialCatalogCommand(error, identity, { direct: [], reserved })).toBeNull();
    for (const field of ["runId", "runnerInstanceId", "normalizedSessionId"]) {
      expect(rejectedInitialCatalogCommand(error, { ...identity, [field]: "other" }, { direct, reserved })).toBeNull();
    }
    expect(read(Object.assign(new Error("capacity"), { runnerCommandResult: result }))).toBeNull();
    for (const change of [
      { status: "indeterminate" }, { controllerSeq: 2 }, { type: "session.open" }, { type: "run.attach" },
      { type: "turn.start" }, { result: { ...result, commandId: "other" } },
      { result: { ...result, result: { code: "command_execution_failed", message: "authorized tool set exceeds the operation limit" } } },
      { result: { ...result, result: { ...rejection, providerFailure: {} } } },
    ]) expect(read(await failure({ ...receipt, ...change }))).toBeNull();
  } finally {
    await core.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("accepts a local command size refusal only when the identical task and base tools fit", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "catalog-local-refusal-"));
  const core = new DurablePrpControlPlane({ ...options, stateDirectory: directory });
  const read = (instructions: string) => {
    try {
      core.queueCommand("run.prepare", { provider: { instructions }, authorizedTools });
    } catch (error) {
      return rejectedInitialCatalogCommand(error, identity, { reserved, direct });
    }
    throw new Error("Expected a byte limit refusal");
  };
  try {
    expect(read("a".repeat(530_000))).toBeNull();
    const instructions = "a".repeat(480_000);
    const commandId = read(instructions);
    expect(commandId).toBeTruthy();
    expect(core.store.state.commands).toHaveLength(0);
    expect(core.queueCommand("run.prepare", { provider: { instructions }, authorizedTools: catalog([]) }).commandId).toBe(commandId);
    expect(read(instructions)).toBeNull();
  } finally {
    await core.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
