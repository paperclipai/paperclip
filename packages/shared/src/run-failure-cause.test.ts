import { describe, expect, it } from "vitest";
import { normalizeRunFailureCause, readRunFailureCause, RUN_FAILURE_CAUSE_MAX_LENGTH, withoutSqlStatementText, runFailureMessage, runFailureSummaryLine } from "./run-failure-cause.js";

describe("run failure cause contract", () => {
  it("leads with the confirmed full disk instead of the later restore failure", () => {
    expect(runFailureMessage({ errorCode: "sandbox_disk_full", error: "The previous turn is no longer active." }))
      .toMatch(/^The agent's computer ran out of disk space/);
    expect(runFailureMessage({ errorCode: "sandbox_disk_full", error: null })).toContain("Retry");
    expect(runFailureMessage({ errorCode: "process_lost", error: "Process lost" })).toBe("Process lost");
    expect(runFailureMessage({ errorCode: null, error: null })).toBeNull();
  });

  it("prefers the specific provider diagnostic line over the generic ACP terminal failure wrapper", () => {
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.\nAPI Error: Connection dropped (ECONNRESET).",
      }),
    ).toBe("API Error: Connection dropped (ECONNRESET).");
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.\nThe model provider reported an error.\nCompacting failed: aborted",
      }),
    ).toBe("Compacting failed: aborted");
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.",
      }),
    ).toBe("ACP agent reported a terminal service failure.");
    expect(
      runFailureSummaryLine({
        error: null,
        stderrExcerpt: "first stderr line\nsecond line",
      }),
    ).toBe("first stderr line");
  });
  it("accepts bounded identifier codes", () => {
    for (const code of ["40001", "ECONNRESET", "provider_http_429", "TypeError", "signal_SIGKILL", "a".repeat(RUN_FAILURE_CAUSE_MAX_LENGTH)]) {
      expect(normalizeRunFailureCause(code)).toBe(code);
    }
  });

  it("rejects message text, SQL, paths, overlong values and non-strings", () => {
    for (const value of ["", "select * from users", "Failed query: update x", "/Users/me/project", "a b",
      "a".repeat(RUN_FAILURE_CAUSE_MAX_LENGTH + 1), 40001, null, undefined, {}]) {
      expect(normalizeRunFailureCause(value)).toBeNull();
    }
  });

  it("reads the cause from a stored result and treats legacy rows as having none", () => {
    expect(readRunFailureCause({ failureCause: "40001", stopReason: "adapter_failed" })).toBe("40001");
    expect(readRunFailureCause({ stopReason: "adapter_failed" })).toBeNull();
    expect(readRunFailureCause(null)).toBeNull();
    expect(readRunFailureCause(["40001"])).toBeNull();
  });

  it("drops Drizzle statement text and parameters but keeps the wrapper and the code", () => {
    const message = 'Failed to save usage: Failed query: update "heartbeat_runs" set "usage_json" = $1 where "id" = $2\nparams: {"token":"sk-secret"},run-1';
    const safe = withoutSqlStatementText(message, "40001");
    expect(safe).toBe("Failed to save usage: Database query failed (40001)");
    expect(safe).not.toMatch(/heartbeat_runs|params|sk-secret|\$1/);
    expect(withoutSqlStatementText("Failed query: select 1", null)).toBe("Database query failed");
  });

  it("drops unwrapped statements with placeholders and ignores an invalid cause", () => {
    expect(withoutSqlStatementText('Lookup failed: select "id" from "issues" where "id" = $1', "not a code"))
      .toBe("Lookup failed: Database query failed");
    expect(withoutSqlStatementText("insert into agents (name) values ($1)")).toBe("Database query failed");
  });

  it("leaves ordinary error text unchanged", () => {
    for (const message of ["Adapter failed", "Select a model from the list", "Process exited with code 1", "Costs $5 per run"]) {
      expect(withoutSqlStatementText(message, "40001")).toBe(message);
    }
  });
});
