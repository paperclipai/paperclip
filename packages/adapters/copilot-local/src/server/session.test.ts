import { describe, expect, it } from "vitest";
import {
  copilotSessionCodec,
  copilotSessionParams,
  savedSessionUsage,
  type CopilotSessionScope,
} from "./session.js";
import type { CopilotUsageReport } from "./usage.js";

const scope: CopilotSessionScope = {
  cwd: "/work/repo",
  workspaceId: "ws-1",
  repoUrl: null,
  repoRef: "main",
  remoteExecution: null,
};

const totals: CopilotUsageReport = {
  usage: { inputTokens: 60, cachedInputTokens: 40, cacheWriteTokens: 5, outputTokens: 12 },
  nanoAiu: 500_000_000,
  premiumRequestCost: 1,
};

describe("copilotSessionParams", () => {
  it("saves the session, where it lives and the usage it has reported", () => {
    expect(copilotSessionParams("sess-1", scope, totals)).toEqual({
      sessionId: "sess-1",
      cwd: "/work/repo",
      workspaceId: "ws-1",
      repoRef: "main",
      usageTotals: totals,
    });
  });

  it("leaves out whatever is not known", () => {
    expect(copilotSessionParams("sess-1", { ...scope, workspaceId: null, repoRef: null }, null)).toEqual({
      sessionId: "sess-1",
      cwd: "/work/repo",
    });
  });

  it("carries the remote execution identity", () => {
    const remoteExecution = { transport: "ssh", host: "box" };

    expect(copilotSessionParams("sess-1", { ...scope, remoteExecution }, null)).toMatchObject({ remoteExecution });
  });
});

describe("savedSessionUsage", () => {
  it("reads the totals saved by copilotSessionParams", () => {
    expect(savedSessionUsage(copilotSessionParams("sess-1", scope, totals))).toEqual(totals);
  });

  it("returns null when none were saved or the params are not an object", () => {
    expect(savedSessionUsage(copilotSessionParams("sess-1", scope, null))).toBeNull();
    expect(savedSessionUsage(null)).toBeNull();
    expect(savedSessionUsage("sess-1")).toBeNull();
  });
});

describe("copilotSessionCodec", () => {
  it("keeps the usage totals through both directions the server applies it", () => {
    const params = copilotSessionParams("sess-1", scope, totals);

    expect(copilotSessionCodec.serialize(params)).toEqual(params);
    expect(copilotSessionCodec.deserialize(params)).toEqual(params);
  });

  it("still normalizes the session like the shared workspace codec", () => {
    expect(copilotSessionCodec.deserialize({ session_id: " sess-1 ", workdir: "/w", usageTotals: totals })).toEqual({
      sessionId: "sess-1",
      cwd: "/w",
      usageTotals: totals,
    });
  });

  it("drops malformed totals rather than saving them", () => {
    const stored = { sessionId: "sess-1", cwd: "/w", usageTotals: { usage: { inputTokens: "many" } } };

    expect(copilotSessionCodec.deserialize(stored)).toEqual({ sessionId: "sess-1", cwd: "/w" });
    expect(copilotSessionCodec.serialize(stored)).toEqual({ sessionId: "sess-1", cwd: "/w" });
  });

  it("has no session without a session id, whatever else is saved", () => {
    expect(copilotSessionCodec.deserialize({ usageTotals: totals })).toBeNull();
    expect(copilotSessionCodec.serialize(null)).toBeNull();
  });

  it("shows the session id as the display id", () => {
    expect(copilotSessionCodec.getDisplayId?.(copilotSessionParams("sess-1", scope, totals))).toBe("sess-1");
    expect(copilotSessionCodec.getDisplayId?.(null)).toBeNull();
  });
});
