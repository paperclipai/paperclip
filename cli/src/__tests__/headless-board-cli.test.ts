import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInMemoryPaperclipBackend,
  type InMemoryPaperclipBackend,
} from "@paperclipai/shared/sdk";
import { readContext } from "../client/context.js";
import { registerAccessCommands } from "../commands/client/access.js";
import { registerAgentCommands } from "../commands/client/agent.js";
import { registerPromptCommands } from "../commands/client/prompt.js";
import { registerBoardCommands } from "../commands/board/index.js";
import { readRepoLocalBoardConfig, resolveBoardClient } from "../commands/board/client.js";
import {
  deleteClaimRecord,
  findClaimRecord,
  readProfileRecord,
  resolveClaimFilePath,
} from "../commands/board/store.js";
import { applyDataDirOverride, type DataDirOptionLike } from "../config/data-dir.js";
import {
  bootstrapUpBoard,
  checkLocalGitignore,
  deriveCompanyIssuePrefix,
  formatUpReadyBanner,
  prepareUpEnvironment,
  registerUpCommand,
  upCommand,
  type UpOptions,
} from "../commands/up.js";

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

async function startBackendServer(backend: InMemoryPaperclipBackend): Promise<{
  apiBase: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const url = new URL(req.url ?? "/", origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (typeof v === "string") {
          headers.set(k, v);
        }
      }

      const ac = new AbortController();
      req.once("close", () => ac.abort());

      const response = await backend.fetch(url.toString(), {
        method: req.method,
        headers,
        body:
          req.method !== "GET" && req.method !== "HEAD" && rawBody.length > 0
            ? rawBody.toString("utf8")
            : undefined,
        signal: ac.signal,
      });

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (!response.body) {
        res.end();
        return;
      }

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            res.write(Buffer.from(value));
          }
        }
      } catch {
        // Stream closed or aborted
      } finally {
        res.end();
      }
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: "server_error",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address() as { port: number };
  return {
    apiBase: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildTestProgram(): Command {
  const program = new Command();
  program.enablePositionalOptions();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerAgentCommands(program);
  registerPromptCommands(program);
  registerAccessCommands(program);
  registerBoardCommands(program);
  return program;
}

describe("headless board CLI (pc)", () => {
  const originalEnv = { ...process.env };
  const cleanupDirs: string[] = [];
  let backend: InMemoryPaperclipBackend;
  let server: { apiBase: string; close: () => Promise<void> };
  let homeDir: string;
  let logs: string[];
  let errs: string[];

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_COMPANY_ID;
    delete process.env.PAPERCLIP_PROFILE;
    delete process.env.PAPERCLIP_CLI_PERSONA;
    delete process.env.PAPERCLIP_CLAIM_TOKEN;
    delete process.env.PAPERCLIP_CLAIM_EPOCH;
    delete process.env.PAPERCLIP_TASK_ID;
    delete process.env.PAPERCLIP_ISSUE_UUID;

    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-board-cli-"));
    cleanupDirs.push(homeDir);
    process.env.PAPERCLIP_HOME = homeDir;
    process.env.PAPERCLIP_CONTEXT = path.join(homeDir, "context.json");

    backend = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });
    server = await startBackendServer(backend);

    logs = [];
    errs = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errs.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    await server.close();
    while (cleanupDirs.length > 0) {
      fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function runCli(args: string[], opts: { includeApiBase?: boolean } = {}): Promise<{
    exitCode: number;
    stdout: string[];
    stderr: string[];
  }> {
    logs = [];
    errs = [];
    const program = buildTestProgram();
    let finalArgs = args;
    if (opts.includeApiBase !== false) {
      const dashIdx = args.indexOf("--");
      finalArgs =
        dashIdx === -1
          ? [...args, "--api-base", server.apiBase]
          : [...args.slice(0, dashIdx), "--api-base", server.apiBase, ...args.slice(dashIdx)];
    }
    try {
      await program.parseAsync(finalArgs, { from: "user" });
      return { exitCode: 0, stdout: [...logs], stderr: [...errs] };
    } catch (err) {
      if (err instanceof ExitSignal) {
        return { exitCode: err.code, stdout: [...logs], stderr: [...errs] };
      }
      throw err;
    }
  }

  it("supports post, passive read without [backlog], reply --after guard, and CAS label --if", async () => {
    const postRes = await runCli(["post", "deploys/prod", "Rolled out v1.2.0", "--as", "lead"]);
    expect(postRes.exitCode).toBe(0);
    expect(postRes.stdout).toEqual(["PAP-1"]);

    const readRes = await runCli(["read", "deploys/prod"]);
    expect(readRes.exitCode).toBe(0);
    const readText = readRes.stdout.join("\n");
    expect(readText).toContain("PAP-1");
    expect(readText).not.toContain("[backlog]");

    const r1 = await runCli(["reply", "PAP-1", "Smoke green", "--as", "qa"]);
    expect(r1.exitCode).toBe(0);
    const commentId1 = r1.stdout[0]!;
    expect(commentId1.length).toBeGreaterThan(10);

    const r2 = await runCli([
      "reply",
      "PAP-1",
      "Following up",
      "--after",
      commentId1,
      "--as",
      "qa",
    ]);
    expect(r2.exitCode).toBe(0);

    // Stale --after returns 409 newer_message
    const stale = await runCli([
      "reply",
      "PAP-1",
      "Stale",
      "--after",
      commentId1,
      "--json",
    ]);
    expect(stale.exitCode).toBe(1);
    expect(JSON.parse(stale.stderr[0]!)).toMatchObject({
      error: "newer_message",
    });

    // CAS labels
    const l1 = await runCli(["label", "PAP-1", "stage=new"]);
    expect(l1.exitCode).toBe(0);

    const l2 = await runCli([
      "label",
      "PAP-1",
      "stage=investigating",
      "owner=worker-1",
      "--if",
      "stage=new",
      "--if-unset",
      "owner",
      "--json",
    ]);
    expect(l2.exitCode).toBe(0);
    expect(JSON.parse(l2.stdout.join("\n"))).toMatchObject({
      kvLabels: { stage: "investigating", owner: "worker-1" },
    });

    const conflict = await runCli([
      "label",
      "PAP-1",
      "stage=investigating",
      "owner=worker-2",
      "--if",
      "stage=new",
      "--json",
    ]);
    expect(conflict.exitCode).toBe(1);
    expect(JSON.parse(conflict.stderr[0]!)).toMatchObject({
      error: "label_conflict",
    });
  });

  it("handles channels routing, board channels, and whoami --as without breaking legacy whoami", async () => {
    const chCreate = await runCli(["channels", "create", "build/auth", "--description", "Auth CI"]);
    expect(chCreate.exitCode).toBe(0);

    const chList = await runCli(["channels", "--prefix", "build/", "--json"]);
    expect(chList.exitCode).toBe(0);
    expect(JSON.parse(chList.stdout.join("\n")).map((c: { path: string }) => c.path)).toEqual([
      "build/auth",
    ]);

    const boardCh = await runCli(["board", "channels", "--json"]);
    expect(boardCh.exitCode).toBe(0);
    expect(JSON.parse(boardCh.stdout.join("\n")).map((c: { path: string }) => c.path)).toEqual([
      "build/auth",
    ]);

    const who = await runCli(["whoami", "--as", "worker-1", "--company", "PAP", "--json"]);
    expect(who.exitCode).toBe(0);
    expect(JSON.parse(who.stdout.join("\n"))).toMatchObject({
      companyPrefix: "PAP",
      actorProfile: "worker-1",
      principalType: "local_trusted",
    });
  });

  it("creates plan.json DAGs, claims --ready, enforces profile claim_not_held, and validates resultSchema", async () => {
    const web = backend.seedProject({ slug: "web-app", name: "Web App" });
    const planPath = path.join(homeDir, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        projectId: "web-app",
        idempotencyKey: "auth-dag-1",
        tasks: [
          {
            key: "review",
            title: "Review auth patch",
            needs: ["patch"],
            labels: { role: "reviewer" },
            resultSchema: "finding@1",
          },
          {
            key: "patch",
            title: "Patch token check",
            labels: { role: "worker" },
          },
        ],
      }),
    );

    const createRes = await runCli([
      "tasks",
      "create",
      "build/auth",
      "--file",
      planPath,
      "--json",
    ]);
    expect(createRes.exitCode).toBe(0);
    const created = JSON.parse(createRes.stdout.join("\n")) as {
      tasks: Array<{ key: string; identifier: string; issue: { id: string; projectId: string } }>;
    };
    expect(created.tasks.map((t) => t.key)).toEqual(["patch", "review"]);
    const patchTask = created.tasks.find((t) => t.key === "patch")!;
    const reviewTask = created.tasks.find((t) => t.key === "review")!;
    expect(patchTask.issue.projectId).toBe(web.id);

    // Reviewer cannot claim blocked review yet
    const blockedClaim = await runCli([
      "tasks",
      "claim",
      "--ready",
      "build/auth",
      "--label",
      "role=reviewer",
      "--json",
    ]);
    expect(blockedClaim.exitCode).toBe(1);

    // Worker 1 claims patch
    const w1Claim = await runCli([
      "tasks",
      "claim",
      "--ready",
      "build/auth",
      "--label",
      "role=worker",
      "--as",
      "worker-1",
      "--json",
    ]);
    expect(w1Claim.exitCode).toBe(0);
    const claimJson = JSON.parse(w1Claim.stdout.join("\n"));
    expect(claimJson.issue.identifier).toBe(patchTask.identifier);

    // Claim stored locally with 0600 permissions
    const storedClaim = findClaimRecord(backend.companyId, patchTask.identifier);
    expect(storedClaim?.profile).toBe("worker-1");
    const claimFileMode =
      fs.statSync(resolveClaimFilePath(backend.companyId, patchTask.issue.id)).mode & 0o777;
    expect(claimFileMode).toBe(0o600);

    // Worker 2 cannot settle worker 1's local claim
    const wrongProfile = await runCli([
      "tasks",
      "complete",
      patchTask.identifier,
      "Hijack",
      "--as",
      "worker-2",
      "--json",
    ]);
    expect(wrongProfile.exitCode).toBe(1);
    expect(JSON.parse(wrongProfile.stderr[0]!)).toMatchObject({
      error: "claim_not_held",
    });

    // Worker 1 renews and completes
    const renewRes = await runCli([
      "tasks",
      "renew",
      patchTask.identifier,
      "--lease",
      "2m",
      "--as",
      "worker-1",
    ]);
    expect(renewRes.exitCode).toBe(0);

    const completeRes = await runCli([
      "tasks",
      "complete",
      patchTask.identifier,
      "Patched",
      "--as",
      "worker-1",
    ]);
    expect(completeRes.exitCode).toBe(0);
    expect(findClaimRecord(backend.companyId, patchTask.identifier)).toBeNull();

    // Now review is unblocked and claimable
    const revClaim = await runCli([
      "tasks",
      "claim",
      "--ready",
      "build/auth",
      "--label",
      "role=reviewer",
      "--as",
      "reviewer-1",
      "--json",
    ]);
    expect(revClaim.exitCode).toBe(0);
    expect(JSON.parse(revClaim.stdout.join("\n")).issue.identifier).toBe(reviewTask.identifier);

    // Completing review without resultSchema data fails with 422
    const badComplete = await runCli([
      "tasks",
      "complete",
      reviewTask.identifier,
      "No data",
      "--as",
      "reviewer-1",
      "--json",
    ]);
    expect(badComplete.exitCode).toBe(1);
    expect(JSON.parse(badComplete.stderr[0]!)).toMatchObject({
      error: "missing_or_invalid_result_schema",
    });

    // Supplying valid --data completes review
    const okComplete = await runCli([
      "tasks",
      "complete",
      reviewTask.identifier,
      "Looks safe",
      "--data",
      '{"severity":"info","title":"Clean"}',
      "--as",
      "reviewer-1",
    ]);
    expect(okComplete.exitCode).toBe(0);
  });

  it("runs tasks via pc tasks run -- <cmd> with env injection, exit settlement, and claim_lost termination", async () => {
    // 1. Happy path with PAPERCLIP_* env verification (including PAPERCLIP_API_KEY)
    backend.seedBoardToken({ token: "brd_run_secret", userId: "user-run" });
    const t1 = await runCli(["tasks", "create", "build/run", "Verify env injection", "--json"]);
    expect(t1.exitCode).toBe(0);
    const id1 = (JSON.parse(t1.stdout.join("\n")) as { identifier: string }).identifier;

    const envCheckScript = [
      "const req = ['PAPERCLIP_TASK_ID','PAPERCLIP_ISSUE_UUID','PAPERCLIP_CLAIM_TOKEN','PAPERCLIP_CLAIM_EPOCH','PAPERCLIP_API_URL','PAPERCLIP_COMPANY_ID','PAPERCLIP_PROFILE','PAPERCLIP_API_KEY'];",
      "for (const k of req) { if (!process.env[k]) { console.error('missing ' + k); process.exit(2); } }",
      `if (process.env.PAPERCLIP_TASK_ID !== ${JSON.stringify(id1)}) process.exit(3);`,
      "if (process.env.PAPERCLIP_PROFILE !== 'runner-1') process.exit(4);",
      "if (process.env.PAPERCLIP_API_KEY !== 'brd_run_secret') process.exit(5);",
    ].join(" ");

    const runOk = await runCli([
      "tasks",
      "run",
      "--ready",
      "build/run",
      "--as",
      "runner-1",
      "--api-key",
      "brd_run_secret",
      "--result",
      "Env verified",
      "--",
      process.execPath,
      "-e",
      envCheckScript,
    ]);
    expect(runOk.exitCode).toBe(0);
    const issue1After = backend.getState().issues.find((i) => i.identifier === id1)!;
    expect(issue1After.status).toBe("done");
    expect(findClaimRecord(backend.companyId, id1)).toBeNull();

    // 2. Non-zero exit marks task blocked (or todo with --requeue-on-error)
    const t2 = await runCli(["tasks", "create", "build/run", "Failing command", "--json"]);
    const id2 = (JSON.parse(t2.stdout.join("\n")) as { identifier: string }).identifier;
    const runFail = await runCli([
      "tasks",
      "run",
      id2,
      "--as",
      "runner-2",
      "--requeue-on-error",
      "--",
      process.execPath,
      "-e",
      "process.exit(7)",
    ]);
    expect(runFail.exitCode).toBe(7);
    expect(backend.getState().issues.find((i) => i.identifier === id2)!.status).toBe("todo");

    // 3. Lease renewal 409 claim_lost terminates child and exits 1 (including external cancel)
    const t3 = await runCli(["tasks", "create", "build/run", "Lost claim test", "--json"]);
    const id3 = (JSON.parse(t3.stdout.join("\n")) as { identifier: string }).identifier;

    const timer = setTimeout(() => {
      // Advance backend clock past the 1s lease so the next renew hits 409 claim_lost
      backend.advanceTime(5_000);
    }, 150);

    try {
      const runLost = await runCli([
        "tasks",
        "run",
        id3,
        "--lease",
        "1s",
        "--as",
        "runner-3",
        "--",
        process.execPath,
        "-e",
        "setTimeout(() => {}, 15000)",
      ]);
      expect(runLost.exitCode).toBe(1);
    } finally {
      clearTimeout(timer);
      deleteClaimRecord(backend.companyId, id3);
    }
  });

  it("terminates pc tasks run child process on external cancel", async () => {
    const t4 = await runCli(["tasks", "create", "build/run", "External cancel claim_lost test", "--json"]);
    const id4 = (JSON.parse(t4.stdout.join("\n")) as { identifier: string }).identifier;
    const cancelTimer = setTimeout(() => {
      void backend.fetch(`http://127.0.0.1/api/issues/${encodeURIComponent(id4)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "cancelled" }),
      });
    }, 150);
    try {
      const runCancelled = await runCli([
        "tasks",
        "run",
        id4,
        "--lease",
        "1s",
        "--as",
        "runner-4",
        "--",
        process.execPath,
        "-e",
        "setTimeout(() => {}, 15000)",
      ]);
      expect(runCancelled.exitCode).toBe(1);
    } finally {
      clearTimeout(cancelTimer);
      deleteClaimRecord(backend.companyId, id4);
    }
  }, 10_000);

  it("supports ask/approve requeue, schemas, schedules, and wait cursor replay/timeout", async () => {
    const t = await runCli(["tasks", "create", "db/migrations", "Drop old col", "--json"]);
    const task = JSON.parse(t.stdout.join("\n")) as { identifier: string; cursor: string };

    await runCli(["tasks", "claim", task.identifier, "--as", "worker-a"]);
    const askRes = await runCli([
      "ask",
      task.identifier,
      "Which strategy?",
      "--choice",
      "blue,green",
      "--human",
      "--as",
      "worker-a",
      "--json",
    ]);
    expect(askRes.exitCode).toBe(0);
    expect(JSON.parse(askRes.stdout.join("\n"))).toMatchObject({
      status: "pending",
      continuationPolicy: "requeue_on_resolve",
    });
    // Claim was released on ask
    expect(findClaimRecord(backend.companyId, task.identifier)).toBeNull();

    // Approve requeues to todo
    const appRes = await runCli(["approve", task.identifier, "--note", "Use green", "--json"]);
    expect(appRes.exitCode).toBe(0);
    expect(backend.getState().issues.find((i) => i.identifier === task.identifier)!.status).toBe(
      "todo",
    );

    // Schemas
    const schemaPath = path.join(homeDir, "audit.schema.json");
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({ type: "object", required: ["passed"], properties: { passed: { type: "boolean" } } }),
    );
    const sCreate = await runCli(["schemas", "create", "audit-check@1", "--file", schemaPath]);
    expect(sCreate.exitCode).toBe(0);

    const sPost = await runCli([
      "post",
      "qa/audit",
      "Audit complete",
      "--schema",
      "audit-check@1",
      '{"passed":true}',
      "--json",
    ]);
    expect(sPost.exitCode).toBe(0);
    expect(JSON.parse(sPost.stdout.join("\n")).blocks[0]).toEqual({
      schema: "audit-check",
      version: 1,
      data: { passed: true },
    });

    // Schedules
    const sched = await runCli(["schedule", "qa/audit", "Recheck", "--in", "5m", "--post", "--json"]);
    expect(sched.exitCode).toBe(0);
    const schedId = (JSON.parse(sched.stdout.join("\n")) as { id: string }).id;
    const schedList = await runCli(["schedules", "list", "--json"]);
    expect(JSON.parse(schedList.stdout.join("\n"))).toHaveLength(1);
    const schedCancel = await runCli(["schedules", "cancel", schedId, "--json"]);
    expect(JSON.parse(schedCancel.stdout.join("\n"))).toEqual({ cancelled: true });

    // Wait cursor replay
    const waitReplay = await runCli([
      "wait",
      task.identifier,
      "--event",
      "interaction.resolved",
      "--after",
      task.cursor,
      "--timeout",
      "1s",
      "--json",
    ]);
    expect(waitReplay.exitCode).toBe(0);
    expect(JSON.parse(waitReplay.stdout.join("\n")).type).toBe("interaction.resolved");

    // Wait timeout exits 1 with { error: "timeout" }
    const waitTimeout = await runCli([
      "wait",
      task.identifier,
      "--event",
      "task.completed",
      "--after",
      "evt_99999",
      "--timeout",
      "50ms",
      "--json",
    ]);
    expect(waitTimeout.exitCode).toBe(1);
    expect(JSON.parse(waitTimeout.stderr[0]!)).toMatchObject({ error: "timeout" });
  });

  it("writes 0600 agent profiles on agent connect and uses them for --as under strict_agent_keys", async () => {
    // Seed backend with a board token and an agent-connect handler / fallback
    backend.setPolicy("strict_agent_keys");
    backend.seedBoardToken({ token: "brd_admin", userId: "user-dotta" });
    const seeded = backend.seedAgent({
      name: "security-scanner",
      role: "security",
      apiKey: "pcp_scanner_key_123",
    });

    // Write profile using store or simulate agent connect via existing profile store
    const { writeProfileRecord } = await import("../commands/board/store.js");
    const profilePath = writeProfileRecord("security-scanner", {
      agentId: seeded.id,
      agentName: seeded.name,
      companyId: backend.companyId,
      apiBase: server.apiBase,
      apiKey: seeded.apiKey,
      role: "security",
    });
    expect(fs.statSync(profilePath).mode & 0o777).toBe(0o600);
    expect(readProfileRecord("security-scanner")?.apiKey).toBe("pcp_scanner_key_123");

    const who = await runCli(["whoami", "--as", "security-scanner", "--json"]);
    expect(who.exitCode).toBe(0);
    expect(JSON.parse(who.stdout.join("\n"))).toMatchObject({
      principalType: "agent",
      agentId: seeded.id,
      agentName: "security-scanner",
    });
  });

  it("boots local board via upCommand without LLM keys and writes context", async () => {
    expect(deriveCompanyIssuePrefix("Acme Corp")).toBe("ACM");
    expect(deriveCompanyIssuePrefix("AI")).toBe("AIP");

    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-up-local-")),
    );
    cleanupDirs.push(repoDir);
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n");
    expect(checkLocalGitignore(repoDir).ignored).toBe(false);

    const prepared = await prepareUpEnvironment({ local: true }, repoDir);
    expect(prepared.dataDir).toBe(path.join(repoDir, ".paperclip", "board"));
    expect(prepared.gitignoreMissing).toBe(true);

    const createdCompanies: Array<{ name: string }> = [];
    const ensuredChannels: string[] = [];

    await upCommand(
      { local: true, companyName: "My Board" },
      {
        run: async (opts) => {
          await opts.afterStart?.({
            apiUrl: "http://127.0.0.1:3199/api",
            databaseUrl: "postgres://embedded",
            host: "127.0.0.1",
            listenPort: 3199,
          });
        },
        createApi: () => ({
          get: async <T>() => [] as unknown as T,
          post: async <T>(_path: string, body?: unknown) => {
            const payload = body as { name: string };
            createdCompanies.push(payload);
            return {
              id: "11111111-1111-4111-8111-111111111111",
              name: payload.name,
              issuePrefix: "MYB",
              status: "active",
            } as unknown as T;
          },
        }),
        ensureGeneralChannel: async (_apiBase, companyId) => {
          ensuredChannels.push(`${companyId}:general`);
          return null;
        },
        updateContext: ({ apiBase, companyId, contextPath }) => {
          const target = contextPath ?? path.join(repoDir, ".paperclip", "context.json");
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(
            target,
            JSON.stringify({
              version: 2,
              currentProfile: "default",
              profiles: { default: { apiBase, companyId } },
            }),
          );
          return target;
        },
      },
      repoDir,
    );

    expect(createdCompanies).toEqual([{ name: "My Board" }]);
    expect(ensuredChannels).toEqual(["11111111-1111-4111-8111-111111111111:general"]);
    const ctx = readContext(path.join(repoDir, ".paperclip", "context.json"));
    expect(ctx.profiles.default?.apiBase).toBe("http://127.0.0.1:3199");
    expect(ctx.profiles.default?.companyId).toBe("11111111-1111-4111-8111-111111111111");

    const output = logs.join("\n");
    expect(output).toContain(
      "Paperclip ready at http://127.0.0.1:3199 (Company: My Board [MYB], mode: local_trusted)",
    );

    const banner = formatUpReadyBanner({
      url: "http://127.0.0.1:3100",
      companyName: "Workspace",
      issuePrefix: "WOR",
      deploymentMode: "local_trusted",
      dataDir: "/tmp/board",
      contextUpdated: true,
      contextPath: "/tmp/context.json",
      companyId: "cid",
    });
    expect(banner).toHaveLength(4);

    // Reusing existing company skips company creation
    const reused = await bootstrapUpBoard({
      api: {
        get: async <T>() =>
          [{ id: "c1", name: "Existing", issuePrefix: "EXI", status: "active" }] as unknown as T,
        post: async () => {
          throw new Error("should not create company");
        },
      },
      apiBase: "http://127.0.0.1:3100",
      companyName: "Ignored",
      ensureGeneralChannel: async () => null,
    });
    expect(reused.reused).toBe(true);
    expect(reused.issuePrefix).toBe("EXI");
  });

  it("handles Commander --no-context boolean option in preAction and upCommand via program.parseAsync", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-up-parse-"));
    execFileSync("git", ["init", "-q"], { cwd: repoDir });

    const prevCwd = process.cwd();
    const prevHome = process.env.PAPERCLIP_HOME;
    const prevConfig = process.env.PAPERCLIP_CONFIG;
    const prevContext = process.env.PAPERCLIP_CONTEXT;
    const prevInstance = process.env.PAPERCLIP_INSTANCE_ID;
    const prevPort = process.env.PORT;

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    try {
      process.chdir(repoDir);
      const runWithArgs = async (argv: string[]) => {
        delete process.env.PAPERCLIP_HOME;
        delete process.env.PAPERCLIP_CONFIG;
        delete process.env.PAPERCLIP_CONTEXT;
        delete process.env.PAPERCLIP_INSTANCE_ID;
        delete process.env.PORT;

        const updateContextCalls: Array<{ contextPath?: string }> = [];
        const testProgram = new Command();
        testProgram.hook("preAction", async (_thisCommand, actionCommand) => {
          const options = actionCommand.optsWithGlobals() as DataDirOptionLike & UpOptions;
          const prepared = await prepareUpEnvironment(options, repoDir);
          const dataDirOptions: DataDirOptionLike = {
            ...options,
            dataDir: prepared.dataDir,
            context: typeof options.context === "string" ? options.context : undefined,
          };
          applyDataDirOverride(dataDirOptions, {
            hasConfigOption: true,
            hasContextOption: true,
          });
        });
        registerUpCommand(testProgram, {
          run: async (opts) => {
            await opts.afterStart?.({
              apiUrl: "http://127.0.0.1:3198/api",
              databaseUrl: "postgres://embedded",
              host: "127.0.0.1",
              listenPort: 3198,
            });
          },
          createApi: () => ({
            get: async <T>() =>
              [{ id: "c1", name: "Local", issuePrefix: "LOC", status: "active" }] as unknown as T,
            post: async <T>() => ({} as T),
          }),
          ensureGeneralChannel: async () => null,
          updateContext: (input) => {
            updateContextCalls.push({ contextPath: input.contextPath });
            return input.contextPath ?? path.join(repoDir, ".paperclip", "context.json");
          },
        });
        await testProgram.parseAsync(argv);
        return {
          updateContextCalls,
          paperclipContext: process.env.PAPERCLIP_CONTEXT,
        };
      };

      // Default (options.context === true from --no-context default): does not crash applyDataDirOverride and keeps .paperclip/context.json
      const realRepoDir = fs.realpathSync(repoDir);
      const defaultRes = await runWithArgs(["node", "pc", "up", "--local"]);
      expect(path.dirname(defaultRes.paperclipContext!)).toBe(
        path.join(realRepoDir, ".paperclip"),
      );
      expect(defaultRes.updateContextCalls).toHaveLength(1);

      // Explicit --no-context (options.context === false): skips context update and does not crash preAction
      logs.length = 0;
      const noCtxRes = await runWithArgs(["node", "pc", "up", "--local", "--no-context"]);
      expect(noCtxRes.updateContextCalls).toHaveLength(0);
      expect(logs.join("\n")).toContain("Context: skipped (--no-context)");

      // Repo-local .paperclip/context.json takes precedence over global PAPERCLIP_CONTEXT unless --context is passed
      const globalCtxPath = path.join(repoDir, "global-context.json");
      fs.writeFileSync(
        globalCtxPath,
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: { default: { apiBase: "http://127.0.0.1:4999", companyId: "global-co" } },
        }),
      );
      const localCtxPath = path.join(repoDir, ".paperclip", "context.json");
      fs.mkdirSync(path.dirname(localCtxPath), { recursive: true });
      fs.writeFileSync(
        localCtxPath,
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: { default: { apiBase: "http://127.0.0.1:3198", companyId: "local-co" } },
        }),
      );
      process.env.PAPERCLIP_CONTEXT = globalCtxPath;
      const repoCfg = readRepoLocalBoardConfig(repoDir);
      expect(repoCfg).toEqual({
        apiBase: "http://127.0.0.1:3198",
        companyId: "local-co",
        source: "local_context",
      });

      const discovered = resolveBoardClient({});
      expect(discovered.apiBase).toBe("http://127.0.0.1:3198");
      expect(discovered.company).toBe("local-co");

      const explicitCtx = resolveBoardClient({ context: globalCtxPath });
      expect(explicitCtx.apiBase).toBe("http://127.0.0.1:4999");
      expect(explicitCtx.company).toBe("global-co");
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = prevHome;
      if (prevConfig === undefined) delete process.env.PAPERCLIP_CONFIG;
      else process.env.PAPERCLIP_CONFIG = prevConfig;
      if (prevContext === undefined) delete process.env.PAPERCLIP_CONTEXT;
      else process.env.PAPERCLIP_CONTEXT = prevContext;
      if (prevInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = prevInstance;
      if (prevPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevPort;
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("prefers --as profile key over PAPERCLIP_API_KEY, refuses ambient keys on untrusted .paperclip.json, and sends explicit requeue=false on pc tasks fail", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cli-sec-"));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-home-sec-"));
    execFileSync("git", ["init", "-q"], { cwd: repoDir });

    const backend = createInMemoryPaperclipBackend({
      agentIdentityPolicy: "delegated_profiles",
    });
    backend.seedAgent({ name: "runner-bot", role: "engineer", apiKey: "pcp_runner_key" });
    backend.seedBoardToken({ token: "brd_ambient_secret", userId: "user-ambient" });
    const srv = await startBackendServer(backend);

    const prevCwd = process.cwd();
    const prevHome = process.env.PAPERCLIP_HOME;
    const prevApiKey = process.env.PAPERCLIP_API_KEY;
    const prevContext = process.env.PAPERCLIP_CONTEXT;

    try {
      process.env.PAPERCLIP_HOME = homeDir;
      process.env.PAPERCLIP_API_KEY = "brd_ambient_secret";
      const profileDir = path.join(homeDir, "profiles");
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(
        path.join(profileDir, "runner-bot.json"),
        JSON.stringify({ agentApiKey: "pcp_runner_key" }),
      );

      // 1. With --as runner-bot, stored profile agent key takes precedence over PAPERCLIP_API_KEY
      const asBot = resolveBoardClient({
        apiBase: srv.apiBase,
        company: backend.companyId,
        as: "runner-bot",
      });
      expect(asBot.apiKey).toBe("pcp_runner_key");
      const who = await asBot.client.whoami();
      expect(who.principalType).toBe("agent");
      expect(who.agentName).toBe("runner-bot");

      // 2. Untrusted repo-local .paperclip.json pointing to an unconfigured origin refuses sending ambient PAPERCLIP_API_KEY
      delete process.env.PAPERCLIP_HOME;
      process.chdir(repoDir);
      const localCtx = path.join(repoDir, "context.json");
      fs.writeFileSync(
        localCtx,
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: {
            default: {
              apiBase: "http://127.0.0.1:49999",
              companyId: "trusted-co",
            },
          },
        }),
      );
      process.env.PAPERCLIP_CONTEXT = localCtx;
      fs.writeFileSync(
        path.join(repoDir, ".paperclip.json"),
        JSON.stringify({
          apiBase: srv.apiBase,
          companyId: backend.companyId,
        }),
      );
      expect(() => resolveBoardClient({})).toThrow(/untrusted \.paperclip\.json/i);

      // Repo-local .paperclip/context.json pointing to an unconfigured origin ALSO refuses ambient PAPERCLIP_API_KEY and originless profile keys
      fs.rmSync(path.join(repoDir, ".paperclip.json"), { force: true });
      fs.mkdirSync(path.join(repoDir, ".paperclip"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".paperclip", "context.json"),
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: {
            default: {
              apiBase: srv.apiBase,
              companyId: backend.companyId,
              apiKeyEnvVarName: "PAPERCLIP_API_KEY",
            },
          },
        }),
      );
      expect(() => resolveBoardClient({})).toThrow(/untrusted \.paperclip\/context\.json/i);
      fs.rmSync(path.join(repoDir, ".paperclip"), { recursive: true, force: true });

      // Explicit --api-key overrides the guard
      const explicitKeyClient = resolveBoardClient({ apiKey: "brd_ambient_secret" });
      expect(explicitKeyClient.apiKey).toBe("brd_ambient_secret");
      process.chdir(prevCwd);
      process.env.PAPERCLIP_HOME = homeDir;

      // 3. pc tasks fail without --requeue sends requeue: false explicitly
      delete process.env.PAPERCLIP_CONTEXT;
      const task = await asBot.client.tasks.create("eng", { title: "Fail test" });
      const claim = await asBot.client.tasks.claim(task.identifier);
      expect(claim).not.toBeNull();

      const prevClaimToken = process.env.PAPERCLIP_CLAIM_TOKEN;
      process.env.PAPERCLIP_CLAIM_TOKEN = claim!.claimToken;
      try {
        const prog = new Command();
        prog.enablePositionalOptions();
        registerBoardCommands(prog);
        await prog.parseAsync([
          "node",
          "pc",
          "tasks",
          "fail",
          task.identifier,
          "boom",
          "--as",
          "runner-bot",
          "--api-base",
          srv.apiBase,
          "--company",
          backend.companyId,
          "--quiet",
        ]);
      } catch (err) {
        if (err instanceof ExitSignal) {
          throw new Error(`pc tasks fail exited ${err.code}: ${errs.join("\n")}`);
        }
        throw err;
      } finally {
        if (prevClaimToken === undefined) delete process.env.PAPERCLIP_CLAIM_TOKEN;
        else process.env.PAPERCLIP_CLAIM_TOKEN = prevClaimToken;
      }

      const readAfter = await asBot.client.read(task.identifier);
      expect(readAfter.kind).toBe("thread");
      if (readAfter.kind === "thread") {
        expect(readAfter.issue.status).toBe("blocked");
      }
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = prevHome;
      if (prevApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = prevApiKey;
      if (prevContext === undefined) delete process.env.PAPERCLIP_CONTEXT;
      else process.env.PAPERCLIP_CONTEXT = prevContext;
      await srv.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
