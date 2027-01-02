import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConnectionFailure } from "../connection-config.js";
import { connectionRequestDiagnostic } from "../connection-target.js";
import { editCreatedSkillThroughStudio } from "../skill-studio-flow.js";
import { AgentRunValidationError } from "./agent-flows.js";
import { journeyFailure } from "./launch.js";

describe("journeyFailure", () => {
  it("writes the run binding observation to private evidence only", async () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const error = new AgentRunValidationError("agent_run_binding_mismatch", issueId, { id: "private-value" }, ["model"]);
    expect(journeyFailure(error)).toEqual({ outcome: "failed", code: "agent_run_binding_mismatch" });
    const directory = await mkdtemp(path.join(tmpdir(), "journey-failure-"));
    try {
      await error.retainFailure!(directory);
      expect(JSON.parse(await readFile(path.join(directory, "agent-run-validation.json"), "utf8")))
        .toEqual({ code: "agent_run_binding_mismatch", issueId, runId: null, fields: ["model"] });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the controlled HTTP status code from a failed API request", () => {
    expect(journeyFailure(new ConnectionFailure("api_status_500"))).toEqual({ outcome: "failed", code: "api_status_500" });
    expect(journeyFailure(new ConnectionFailure("api_status_409"))).toEqual({ outcome: "failed", code: "api_status_409" });
  });

  it("keeps the controlled transport failure codes", () => {
    for (const code of ["api_request_failed", "sensitive_api_request_failed", "invalid_api_route", "invalid_api_timeout"]) {
      expect(journeyFailure(new ConnectionFailure(code))).toEqual({ outcome: "failed", code });
    }
  });

  it("matches a connection failure loaded from another module instance by its class name", () => {
    class ConnectionFailure extends Error {}
    expect(journeyFailure(new ConnectionFailure("api_status_502"))).toEqual({ outcome: "failed", code: "api_status_502" });
  });

  it("retains only allowlisted fields from a provider's copy of a transport failure", () => {
    class ConnectionFailure extends Error {
      constructor(readonly requestDiagnostic: unknown, code = "api_request_failed") { super(code); }
    }
    const diagnostic = { method: "GET", operation: "/api/agents/:id", cause: "timeout", attempt: 3 };
    expect(connectionRequestDiagnostic(new ConnectionFailure({ ...diagnostic, headers: "secret" }))).toEqual(diagnostic);
    for (const overrides of [
      { method: "GET secret" }, { operation: "/api/agents/secret" }, { cause: "secret" }, { attempt: 4 },
    ]) {
      expect(connectionRequestDiagnostic(new ConnectionFailure({ ...diagnostic, ...overrides }))).toBeUndefined();
    }
    expect(connectionRequestDiagnostic(new ConnectionFailure(diagnostic, "api_status_502"))).toBeUndefined();
  });

  it("keeps the Studio step through final journey grading without browser details", async () => {
    const page = { getByRole() { throw new Error("https://private.example/?token=secret skill-body"); } };
    const error = await editCreatedSkillThroughStudio({ page: page as never, skillId: "owned", skillName: "owned",
      marker: "marker", deadlineAt: Date.now() + 1000, read: async () => ({}) }).catch(error => error);
    expect(journeyFailure(error)).toEqual({ outcome: "failed", code: "skill_studio_open_card_failed" });
    expect(JSON.stringify(error)).not.toMatch(/private|token|secret|skill-body/);
    expect(error.cause).toBeUndefined();
  });

  it("never retains free-form messages", () => {
    expect(journeyFailure(new ConnectionFailure("api_status_500 https://example.test/?token=secret"))).toEqual({ outcome: "failed", code: "journey_operation_failed" });
    expect(journeyFailure(new Error("api_status_500"))).toEqual({ outcome: "failed", code: "journey_operation_failed" });
    expect(journeyFailure(new Error("page.click: Timeout 30000ms exceeded"))).toEqual({ outcome: "failed", code: "journey_operation_failed" });
  });
});
