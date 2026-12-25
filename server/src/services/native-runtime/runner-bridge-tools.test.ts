import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { materializeAsset } from "./runtime-context.js";
import { taskBridgeApiRequest } from "./paperclip-runner-tool-authority.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeWorkspaceTool, readAssignedSkill, readWorkspaceUploadFile, runnerBridgeDefinitions, workspaceCommandSandboxAvailable, settleRunnerBridgeRead } from "./runner-bridge-tools.js";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const root = async () => { const directory = await mkdtemp(join(tmpdir(), "dot-bridge-")); roots.push(directory); return directory; };
const authorize = async () => {};
describe("Runner workspace bridge", () => {
  it("guards new writes, existing content, traversal and symlinks", async () => {
    const directory = await root(), outside = await root();
    const result = await executeWorkspaceTool(directory, "workspace_write", { path: "hello.txt", text: "hello 🌍", expectedSha256: null }, authorize) as any;
    expect(result.byteSize).toBe(Buffer.byteLength("hello 🌍"));
    expect(await executeWorkspaceTool(directory, "workspace_read", { path: "hello.txt" }, authorize)).toMatchObject({ text: "hello 🌍", sha256: result.sha256 });
    await expect(executeWorkspaceTool(directory, "workspace_write", { path: "hello.txt", text: "overwrite", expectedSha256: null }, authorize)).rejects.toThrow();
    await expect(executeWorkspaceTool(directory, "workspace_write", { path: "hello.txt", text: "overwrite", expectedSha256: "0".repeat(64) }, authorize)).rejects.toThrow("conflict");
    await executeWorkspaceTool(directory, "workspace_write", { path: "hello.txt", text: "updated", expectedSha256: result.sha256 }, authorize);
    await expect(executeWorkspaceTool(directory, "workspace_read", { path: "../hello.txt" }, authorize)).rejects.toThrow();
    await writeFile(join(outside, "private.txt"), "PRIVATE");
    await symlink(outside, join(directory, "outside"));
    await expect(readWorkspaceUploadFile(directory, "../private.txt")).rejects.toThrow();
    await expect(readWorkspaceUploadFile(directory, "outside/private.txt")).rejects.toThrow("symlink_denied");
    expect((await readWorkspaceUploadFile(directory, "hello.txt")).toString()).toBe("updated");
    await expect(executeWorkspaceTool(directory, "workspace_read", { path: "outside/private.txt" }, authorize)).rejects.toThrow("symlink");
  });
  it.each(["workspace", "skill"])("preserves Unicode characters across %s text pages", async mode => {
    const text = "a".repeat(5999) + "🌍" + "z".repeat(6000) + "🚀";
    const directory = await root();
    await writeFile(join(directory, "unicode.txt"), text);
    const bundle = await materializeAsset([{ path: "SKILL.md", content: Buffer.from(text), mode: 0o444 }]);
    const context = { skills: [{ key: "unicode", runtimeName: "unicode", versionId: "version-1", bundle }] } as any;
    const read = async (offset: number) => (mode === "workspace"
      ? executeWorkspaceTool(directory, "workspace_read", { path: "unicode.txt", offset }, authorize)
      : readAssignedSkill(context, { skill: "unicode", offset })) as Promise<{ text: string; nextOffset: number | null; sha256: string; byteSize: number }>;
    const first = await read(0);
    expect(first.nextOffset).toBe(5999);
    expect(first.text).toBe("a".repeat(5999));
    let combined = first.text, next = first.nextOffset;
    while (next !== null) {
      const page = await read(next);
      expect(page.sha256).toBe(first.sha256);
      expect(page.byteSize).toBe(Buffer.byteLength(text));
      expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
      combined += page.text;
      next = page.nextOffset;
    }
    expect(combined).toBe(text);
    await expect(read(6000)).rejects.toThrow("offset_splits_character");
  });

  it("excludes instance state from workspace reads, writes, listings and upload reads", async () => {
    const directory = await root();
    await mkdir(join(directory, ".paperclip"));
    await writeFile(join(directory, ".paperclip", ".env"), "SYNTHETIC_INSTANCE_SECRET");
    await mkdir(join(directory, "nested", ".PaPeRcLiP"), { recursive: true });
    for (const path of [".paperclip/.env", "nested/.PaPeRcLiP/config.json"]) {
      await expect(executeWorkspaceTool(directory, "workspace_read", { path }, authorize)).rejects.toThrow("instance_state_denied");
      await expect(executeWorkspaceTool(directory, "workspace_write", { path, text: "overwrite", expectedSha256: null }, authorize)).rejects.toThrow("instance_state_denied");
      await expect(readWorkspaceUploadFile(directory, path)).rejects.toThrow("instance_state_denied");
    }
    await expect(executeWorkspaceTool(directory, "workspace_list", { path: ".paperclip" }, authorize)).rejects.toThrow("instance_state_denied");
    expect(await executeWorkspaceTool(directory, "workspace_list", { path: "" }, authorize)).toMatchObject({ entries: [{ name: "nested" }] });
    expect(await readFile(join(directory, ".paperclip", ".env"), "utf8")).toBe("SYNTHETIC_INSTANCE_SECRET");
  });

  it.skipIf(!workspaceCommandSandboxAvailable())("denies command access to instance keys while preserving ordinary workspace work", async () => {
    const directory = join(await root(), "project.[safe]");
    await mkdir(directory);
    await mkdir(join(directory, ".paperclip"));
    await mkdir(join(directory, "nested", ".PaPeRcLiP"), { recursive: true });
    const keys = [".paperclip/.env", "nested/.PaPeRcLiP/config.json"];
    for (const key of keys) await writeFile(join(directory, key), "SYNTHETIC_INSTANCE_SECRET");
    for (const key of keys) {
      const read = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/cat", args: [key] }, authorize) as any;
      expect(read.exitCode).not.toBe(0);
      expect(read.output).not.toContain("SYNTHETIC_INSTANCE_SECRET");
      const write = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sh", args: ["-c", 'printf overwrite > "$1"', "sh", key] }, authorize) as any;
      expect(write.exitCode).not.toBe(0);
      expect(await readFile(join(directory, key), "utf8")).toBe("SYNTHETIC_INSTANCE_SECRET");
    }
    const ordinary = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sh", args: ["-c", "printf hello > result.txt"] }, authorize) as any;
    expect(ordinary.exitCode).toBe(0);
    expect(await readFile(join(directory, "result.txt"), "utf8")).toBe("hello");
  });

  it("distinguishes asking for help from requesting execution on the target task", () => {
    const comment = runnerBridgeDefinitions({ workspace: false, skills: false, api: true, mode: "standard" }).find(tool => tool.name === "comment_on_task");
    expect(comment?.description).toContain("Omit `resume` when asking for help with your own task, even if the target task is blocked on yours.");
    expect(comment?.description).toContain("`resume` applies to the target task, not the task you are asking help with.");
    expect(comment?.description).toContain("bounded interaction while the target is blocked; it does not resume the target's normal work.");
    expect(comment?.description).toContain("even if the target task finishes before they read the comment.");
    expect(comment?.description).toContain("On a finished task, this reopens the task for follow-up.");
    expect(comment?.description).toContain("Resume does not interrupt an active run or force immediate execution.");
    expect(comment?.description).toContain("ask for an existing test result without `resume`; request a new test run with `resume: true`.");
    expect(comment?.description).toContain("rather than creating a duplicate task or editing that task's workspace files.");
    expect(comment?.description).toContain("Comments on running work are normally queued for the start of the assignee's next turn.");
    expect(comment?.description).toContain("If the assignee has an active session goal that is currently working and the live runner acknowledges steering, the comment may instead be delivered to the current turn.");
    expect(comment?.description).toContain("For a queued comment, resume: true preserves delivery even if the assignee completes the task first; without it, a comment on finished work is only a note.");
    expect(comment?.description).toContain("If the live runner acknowledges steering, report the comment as delivered, not completed.");
    expect(comment?.description).toContain("Report a queued requirement as saved for the next turn, not as already applied.");
    expect(comment?.description).toContain("Requires an explicit taskId UUID; use report_progress with body and idempotencyKey for the active task.");
    const schema = comment?.inputSchema as { required: string[]; properties: Record<string, { type: string; description?: string }> };
    expect(schema.required).not.toContain("resume");
    expect(schema.properties.resume?.type).toBe("boolean");
    expect(schema.properties.resume?.description).toContain("This flag applies to the target task, not the caller's task.");
    expect(schema.properties.resume?.description).toContain("even if the task finishes before they read the comment.");
  });
  it("forwards a comment's explicit resume intent to the comment API and omits it otherwise", () => {
    const taskId = "8ba8b5a2-066a-4bb2-b591-e396942ecdf5";
    expect(taskBridgeApiRequest("comment_on_task", { taskId, body: "Set the headline to Launch sooner.", resume: true }).body)
      .toEqual({ body: "Set the headline to Launch sooner.", resume: true });
    expect(taskBridgeApiRequest("comment_on_task", { taskId, body: "FYI only." }).body).toEqual({ body: "FYI only." });
    expect(taskBridgeApiRequest("comment_on_task", { taskId, body: "FYI only.", resume: false }).body).toEqual({ body: "FYI only." });
  });

  it.skipIf(process.platform === "linux")("does not expose or execute commands without descendant containment", async () => {
    const directory = await root();
    expect(workspaceCommandSandboxAvailable()).toBe(false);
    const tools = runnerBridgeDefinitions({ workspace: true, skills: false, api: false, mode: "standard" }).map(tool => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["workspace_list", "workspace_read", "workspace_write"]));
    expect(tools).not.toContain("workspace_run");
    await expect(executeWorkspaceTool(directory, "workspace_run", {
      program: "/bin/sh", args: ["-c", "printf escaped > unexpected.txt"],
    }, authorize)).rejects.toThrow("command_sandbox_unavailable");
    await expect(readFile(join(directory, "unexpected.txt"))).rejects.toThrow();
  });

  it.skipIf(!workspaceCommandSandboxAvailable()).each(["completion", "timeout", "revocation"])("terminates detached descendants on %s", async mode => {
      const directory = await root();
      await writeFile(join(directory, "detach.py"), `import os, time, sys
if os.fork() == 0:
    os.setsid()
    for fd in (0, 1, 2):
        os.close(fd)
    for tick in range(500):
        with open("ticks.txt", "w") as out:
            out.write(str(tick))
        time.sleep(0.02)
    os._exit(0)
while not os.path.exists("ticks.txt"):
    time.sleep(0.01)
if sys.argv[1] != "completion":
    time.sleep(20)
`);
      let revoked = false;
      const result = await executeWorkspaceTool(directory, "workspace_run", {
        program: "/usr/bin/python3", args: ["detach.py", mode], timeoutMs: mode === "timeout" ? 1000 : 5000,
      }, async () => {
        if (revoked) throw new Error("revoked");
        if (mode === "revocation") revoked = await readFile(join(directory, "ticks.txt")).then(() => true, () => false);
      }) as any;
      expect(result.stopped).toBe(mode === "timeout" ? "timeout" : mode === "revocation" ? "authority_revoked" : null);
      const final = await readFile(join(directory, "ticks.txt"), "utf8");
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(await readFile(join(directory, "ticks.txt"), "utf8")).toBe(final);
    });

  it("serializes overlapping writes so only one observed hash can commit", async () => {
    const directory = await root();
    const initial = await executeWorkspaceTool(directory, "workspace_write", { path: "shared.txt", text: "initial", expectedSha256: null }, authorize) as any;
    let entered!: () => void, release!: () => void, authorizations = 0;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = executeWorkspaceTool(directory, "workspace_write", { path: "shared.txt", text: "first", expectedSha256: initial.sha256 }, async () => {
      if (++authorizations === 2) { entered(); await gate; }
    });
    await waiting;
    const second = executeWorkspaceTool(directory, "workspace_write", { path: "shared.txt", text: "second", expectedSha256: initial.sha256 }, authorize);
    const observed = Promise.allSettled([first, second]);
    release();
    const results = await observed;
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: "runner_workspace_write_conflict" }) });
    expect(await readFile(join(directory, "shared.txt"), "utf8")).toBe("first");
  });

  it.skipIf(!workspaceCommandSandboxAvailable())("runs useful commands but denies files outside the workspace and injected credentials", async () => {
    const directory = await root(), outside = await root();
    const secret = join(outside, "private.txt"); await writeFile(secret, "PRIVATE");
    const success = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sh", args: ["-c", "printf hello > output.txt; printf '%s' \"${PAPERCLIP_SECRETS_MASTER_KEY-unset}\"" ] }, authorize);
    expect(success).toMatchObject({ exitCode: 0, output: "unset", stopped: null });
    expect(await readFile(join(directory, "output.txt"), "utf8")).toBe("hello");
    const read = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/cat", args: [secret] }, authorize);
    expect(read).toMatchObject({ exitCode: 1 }); expect(String((read as any).output)).not.toContain("PRIVATE");
    const write = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sh", args: ["-c", 'printf stolen > "$1" || exit 1', "sh", secret] }, authorize);
    expect(await readFile(secret, "utf8")).toBe("PRIVATE");
    expect(write).toMatchObject({ stopped: null, exitCode: expect.any(Number) }); expect((write as { exitCode: number }).exitCode).not.toBe(0);
  });
  it.skipIf(!workspaceCommandSandboxAvailable())("stops its owned process on authority loss and bounds output", async () => {
    const directory = await root(); let calls = 0;
    const result = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sleep", args: ["20"] }, async () => { if (++calls > 2) throw new Error("revoked"); });
    expect(result).toMatchObject({ stopped: "authority_revoked" });
    const large = await executeWorkspaceTool(directory, "workspace_run", { program: "/bin/sh", args: ["-c", "yes x | head -c 50000"] }, authorize) as any;
    expect(large.truncated).toBe(true); expect(Buffer.byteLength(large.output)).toBeLessThanOrEqual(24000);
  });
  it("reads only a pinned skill file and detects tampering", async () => {
    const bundle = await materializeAsset([{ path: "SKILL.md", content: Buffer.from("# Assigned skill\nUse the pinned instructions."), mode: 0o444 }]);
    const context = { skills: [{ key: "assigned", runtimeName: "assigned", versionId: "version-1", bundle }] } as any;
    expect(await readAssignedSkill(context, { skill: "assigned" })).toMatchObject({ versionId: "version-1", text: "# Assigned skill\nUse the pinned instructions." });
    await expect(readAssignedSkill(context, { skill: "not-assigned" })).rejects.toThrow("not_assigned");
    const saved = { skills: [{ key: "company/company-1/qa-saved-skill", runtimeName: "qa-saved-skill--33910b3ce6", versionId: "version-1", bundle }] } as any;
    expect(await readAssignedSkill(saved, { skill: "qa-saved-skill" })).toMatchObject({ skill: "company/company-1/qa-saved-skill", versionId: "version-1" });
    expect(await readAssignedSkill(saved, { skill: "/qa-saved-skill" })).toMatchObject({ skill: "company/company-1/qa-saved-skill" });
    expect(await readAssignedSkill(saved, { skill: " /QA-Saved-Skill " })).toMatchObject({ skill: "company/company-1/qa-saved-skill" });
    const twins = { skills: [saved.skills[0], { ...saved.skills[0], key: "paperclipai/paperclip/qa-saved-skill", runtimeName: "qa-saved-skill--aa" }] } as any;
    await expect(readAssignedSkill(twins, { skill: "qa-saved-skill" })).rejects.toThrow("not_assigned");
    expect(await readAssignedSkill(twins, { skill: "qa-saved-skill--aa" })).toMatchObject({ skill: "paperclipai/paperclip/qa-saved-skill" });
    await expect(readAssignedSkill(context, { skill: "assigned", path: "../private" })).rejects.toThrow();
    const restore = vi.fn(async (skill: typeof context.skills[number]) => skill);
    await expect(readAssignedSkill(context, { skill: "assigned", path: "not-pinned.txt" }, restore)).rejects.toThrow("not_pinned");
    expect(restore).not.toHaveBeenCalled();
    await expect(readAssignedSkill({ ...context, skills: [{ ...context.skills[0], bundle: { ...bundle, manifestDigest: createHash("sha256").update("different").digest("hex") } }] }, { skill: "assigned" }, restore)).rejects.toThrow("manifest_digest");
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("repairs a pinned file with invalid UTF-8 before decoding it", async () => {
    const content = Buffer.from("# Original skill");
    const bundle = await materializeAsset([{ path: "SKILL.md", content, mode: 0o444 }], "skill");
    const directory = await root();
    const rootPath = join(directory, "bundles", bundle.digest);
    const manifest = join("manifests", `${bundle.digest}.json`);
    await mkdir(rootPath, { recursive: true });
    await mkdir(join(directory, "manifests"));
    await copyFile(join(bundle.rootPath, "..", "..", manifest), join(directory, manifest));
    await writeFile(join(rootPath, "SKILL.md"), Buffer.alloc(content.length, 0xff));
    const context = { skills: [{ key: "assigned", runtimeName: "assigned", versionId: "v1", bundle: { ...bundle, rootPath } }] } as Parameters<typeof readAssignedSkill>[0];
    const restore = vi.fn(async () => ({ ...context.skills[0], bundle }));
    await expect(readAssignedSkill(context, { skill: "assigned" }, restore)).resolves.toMatchObject({ text: content.toString() });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(context.skills[0], "SKILL.md");
  });

  it("settles missing-file reads without disclosing host paths or leaving an unknown effect", async () => {
    const directory = await root();
    const result = await settleRunnerBridgeRead(() => executeWorkspaceTool(directory, "workspace_read", { path: "missing.txt" }, authorize));
    expect(result).toMatchObject({ outcome: "failed", code: "runner_bridge_file_not_found" });
    expect(JSON.stringify(result)).not.toContain(directory);
    expect(await settleRunnerBridgeRead(async () => { throw new Error("runner_skill_file_not_pinned"); })).toMatchObject({ outcome: "failed", code: "runner_skill_file_not_pinned" });
  });

  it("advertises only available tools in the current work mode", () => {
    const tools = runnerBridgeDefinitions({ workspace: false, skills: false, api: false, mode: "ask" }).map(tool => tool.name);
    expect(tools).toEqual(["get_identity", "list_people"]);
    expect(runnerBridgeDefinitions({ workspace: true, skills: true, api: true, mode: "planning" }).map(tool => tool.name)).not.toContain("workspace_run");
  });
});
