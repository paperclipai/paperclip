import { describe, expect, it } from "vitest";
import { workspaceSessionCodec } from "./workspace-session-codec.js";

describe("workspaceSessionCodec", () => {
  it("normalizes aliased keys and trims values", () => {
    expect(
      workspaceSessionCodec.deserialize({
        session_id: "  abc  ",
        workdir: "/work/tree",
        workspace_id: "ws-1",
        repo_url: "https://example.test/r.git",
        repo_ref: "main",
        ignored: "x",
      }),
    ).toEqual({
      sessionId: "abc",
      cwd: "/work/tree",
      workspaceId: "ws-1",
      repoUrl: "https://example.test/r.git",
      repoRef: "main",
    });
  });

  it("rejects anything without a usable session id", () => {
    expect(workspaceSessionCodec.deserialize(null)).toBeNull();
    expect(workspaceSessionCodec.deserialize([])).toBeNull();
    expect(workspaceSessionCodec.deserialize({ cwd: "/x" })).toBeNull();
    expect(workspaceSessionCodec.deserialize({ sessionId: "   " })).toBeNull();
    expect(workspaceSessionCodec.serialize(null)).toBeNull();
  });

  it("round-trips through serialize and omits absent fields", () => {
    const stored = workspaceSessionCodec.serialize({ sessionId: "s-1", cwd: "/w" });
    expect(stored).toEqual({ sessionId: "s-1", cwd: "/w" });
    expect(workspaceSessionCodec.deserialize(stored)).toEqual(stored);
  });

  it("keeps a valid remote execution identity and drops a malformed one", () => {
    const withRemote = workspaceSessionCodec.deserialize({
      sessionId: "s-1",
      remoteExecution: { transport: "ssh", host: "build.example", port: 22, username: "dev", remoteCwd: "/srv/app" },
    });
    expect(withRemote?.remoteExecution).toBeTruthy();
    expect(workspaceSessionCodec.deserialize({ sessionId: "s-1", remoteExecution: "nope" })).toEqual({ sessionId: "s-1" });
  });

  it("derives the display id from any session id spelling", () => {
    expect(workspaceSessionCodec.getDisplayId?.({ sessionID: "x-9" })).toBe("x-9");
    expect(workspaceSessionCodec.getDisplayId?.(null)).toBeNull();
    expect(workspaceSessionCodec.getDisplayId?.({ cwd: "/w" })).toBeNull();
  });
});
