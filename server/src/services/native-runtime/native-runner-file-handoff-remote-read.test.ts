import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readVerifiedWorkspaceFile } from "./native-runner-file-handoff.js";

const body = Buffer.from("screenshot bytes");
const sha256 = createHash("sha256").update(body).digest("hex");
const binding = (readRemoteTaskFile: () => Promise<Buffer>) => ({
  companyId: "company", issueId: "issue", runId: "run", agentId: "agent", workspaceRoot: "/workspace",
  executionTargetKind: "remote" as const, readRemoteTaskFile,
});
const request = (contentRef: string) => ({ filename: "shot.png", contentType: "image/png", byteSize: body.length, sha256, contentRef, title: "Shot" });

describe("remote deliverable reads", () => {
  it("names a refused read of a hidden path so the agent can move the file", async () => {
    const refused = binding(async () => { throw new Error("Plugin Runner file access unavailable"); });
    await expect(readVerifiedWorkspaceFile(refused, request(".paperclip-deliverables/shot.png")))
      .rejects.toThrow(/^paperclip_runner_file_handoff_hidden_path_unreadable: .*visible workspace directory/);
    await expect(readVerifiedWorkspaceFile(refused, request("/tasks/t/home/.local/state/shot.png")))
      .rejects.toThrow(/^paperclip_runner_file_handoff_hidden_path_unreadable:/);
  });

  it("gives other host read failures a stable code and keeps coded failures", async () => {
    await expect(readVerifiedWorkspaceFile(binding(async () => { throw new Error("provider said no"); }), request("screenshots/shot.png")))
      .rejects.toThrow(/^paperclip_runner_file_handoff_remote_read_failed:/);
    // "." and ".." are directory references, not hidden names.
    for (const contentRef of ["./screenshots/shot.png", "screenshots/../shot.png"]) {
      await expect(readVerifiedWorkspaceFile(binding(async () => { throw new Error("provider said no"); }), request(contentRef)))
        .rejects.toThrow(/^paperclip_runner_file_handoff_remote_read_failed:/);
    }
    const missing = new Error("paperclip_runner_file_handoff_workspace_file_missing: Create or copy the file");
    await expect(readVerifiedWorkspaceFile(binding(async () => { throw missing; }), request(".hidden/shot.png"))).rejects.toBe(missing);
  });

  it("reads a visible path", async () => {
    await expect(readVerifiedWorkspaceFile(binding(async () => body), request("screenshots/shot.png")))
      .resolves.toMatchObject({ filename: "shot.png", sha256 });
  });
});
