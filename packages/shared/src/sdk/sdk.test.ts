import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { isolateSdkHome } from "./test-home.js";
import {
  createInMemoryPaperclipBackend,
  paperclip,
  PaperclipError,
} from "./index.js";

describe("@paperclipai/sdk", () => {
  beforeEach(isolateSdkHome);

  it("resolves default company lazily and supports prefix or UUID", async () => {
    const mem = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });

    const byDefault = paperclip({ fetch: mem.fetch });
    const me = await byDefault.whoami();
    expect(me.companyId).toBe(mem.companyId);
    expect(me.companyPrefix).toBe("PAP");

    const byPrefix = paperclip({ fetch: mem.fetch, company: "PAP" });
    expect((await byPrefix.whoami()).companyId).toBe(mem.companyId);

    const byUuid = paperclip({ fetch: mem.fetch, company: mem.companyId });
    expect((await byUuid.whoami()).companyId).toBe(mem.companyId);
  });

  it("resolves Node ~/.paperclip context and profile keys automatically", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "paperclip-sdk-home-"));
    try {
      mkdirSync(join(homeDir, ".paperclip", "profiles"), { recursive: true });
      const mem = createInMemoryPaperclipBackend({
        agentIdentityPolicy: "strict_agent_keys",
      });
      mem.seedAgent({ name: "scanner", role: "security", apiKey: "pcp_scanner_secret" });
      mem.seedBoardToken({ token: "brd_human", userId: "user-dotta" });

      writeFileSync(
        join(homeDir, ".paperclip", "context.json"),
        JSON.stringify({ companyId: mem.companyId, apiKey: "brd_human" }),
      );
      writeFileSync(
        join(homeDir, ".paperclip", "profiles", "scanner.json"),
        JSON.stringify({ agent_api_key: "pcp_scanner_secret" }),
      );

      const client = paperclip({ fetch: mem.fetch, homeDir });
      // Human token with --as adhoc is rejected under strict_agent_keys
      await expect(client.as("adhoc").whoami()).rejects.toMatchObject({
        name: "PaperclipError",
        status: 403,
        code: "agent_key_required",
      });

      // Switching to .as("scanner") automatically loads ~/.paperclip/profiles/scanner.json
      const scannerWho = await client.as("scanner").whoami();
      expect(scannerWho.principalType).toBe("agent");
      expect(scannerWho.agentName).toBe("scanner");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("enforces delegated_profiles, registered agent collision, and scopes", async () => {
    const mem = createInMemoryPaperclipBackend({
      agentIdentityPolicy: "delegated_profiles",
    });
    mem.seedAgent({ name: "ceo", apiKey: "pcp_ceo_key" });
    mem.seedBoardToken({ token: "brd_dotta", userId: "user-dotta" });

    const anon = paperclip({ fetch: mem.fetch, company: mem.companyId });
    await expect(anon.whoami()).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });

    const dotta = paperclip({
      fetch: mem.fetch,
      company: mem.companyId,
      apiKey: "brd_dotta",
    });

    // Impersonating registered @ceo without key fails closed with 409
    await expect(dotta.as("ceo").whoami()).rejects.toMatchObject({
      status: 409,
      code: "profile_matches_registered_agent",
    });

    // Ephemeral profile runs with X-Paperclip-Actor-Profile
    const helper = dotta.as("worker-1");
    const who = await helper.whoami();
    expect(who.principalType).toBe("user");
    expect(who.actorProfile).toBe("worker-1");

    // Scoped handle restricts channels
    const scoped = dotta.as("build-bot", {
      scopes: { channels: ["build/*"], actions: ["read", "post"] },
    });
    const post = await scoped.post("build/auth", "CI passed");
    expect(post.channel).toBe("build/auth");
    await expect(scoped.post("deploys/prod", "No access")).rejects.toMatchObject({
      status: 403,
      code: "scope_denied",
    });
  });

  it("supports lazy channels, passive posts, replies with --after guard, and subtree reads", async () => {
    const mem = createInMemoryPaperclipBackend();
    const board = paperclip({ fetch: mem.fetch }).as("lead");

    const post1 = await board.post("build/auth", "Initial auth note", {
      labels: { env: "dev" },
    });
    expect(post1.isPassivePost).toBe(true);
    expect(post1.status).toBe("backlog");
    expect(post1.description).toBeNull();

    await board.post("build/ui", "UI lint clean");
    await board.post("deploys/prod", "Prod green");

    const buildSubtree = await board.read("build/");
    expect(buildSubtree.kind).toBe("channel");
    if (buildSubtree.kind === "channel") {
      expect(buildSubtree.items.map((i) => i.channel)).toEqual([
        "build/auth",
        "build/ui",
      ]);
    }

    const r1 = await board.reply(post1.identifier, "First reply");
    const r2 = await board.reply(post1.identifier, "Second reply", { after: r1.id });
    expect(r2.body).toBe("Second reply");

    // Stale --after returns 409 newer_message
    await expect(
      board.reply(post1.identifier, "Stale reply", { after: r1.id }),
    ).rejects.toMatchObject({ status: 409, code: "newer_message" });

    // Promote passive post to queued task preserving ID and history
    const promoted = await board.tasks.create(post1.identifier, {
      priority: "high",
      labels: { role: "worker" },
    });
    expect(promoted.id).toBe(post1.id);
    expect(promoted.status).toBe("todo");

    const detail = await board.read(post1.identifier);
    expect(detail.kind).toBe("thread");
    if (detail.kind === "thread") {
      expect(detail.comments).toHaveLength(2);
    }
  });

  it("handles CAS label updates and conflicts", async () => {
    const mem = createInMemoryPaperclipBackend();
    const board = paperclip({ fetch: mem.fetch });

    const task = await board.tasks.create("triage", {
      title: "Investigate spike",
      labels: { stage: "new" },
    });

    const updated = await board.label(task.identifier, {
      set: { stage: "investigating", owner: "agent-a" },
      if: { stage: "new", owner: null },
    });
    expect(updated.kvLabels).toEqual({ stage: "investigating", owner: "agent-a" });

    await expect(
      board.label(task.identifier, {
        set: { stage: "investigating", owner: "agent-b" },
        if: { stage: "new" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "label_conflict",
    });

    await expect(
      board.label(task.identifier, { set: { "paperclip.pr": "123" } }),
    ).rejects.toMatchObject({ status: 400, code: "reserved_label" });
  });

  it("enforces schema immutability, block validation, and task resultSchema", async () => {
    const mem = createInMemoryPaperclipBackend();
    const board = paperclip({ fetch: mem.fetch });

    const list = await board.schemas.list();
    expect(list.some((s) => s.ref === "test-report@1")).toBe(true);

    const def = {
      type: "object",
      required: ["passed"],
      properties: { passed: { type: "boolean" } },
    };
    const first = await board.schemas.create({
      ref: "audit-verdict@1",
      jsonSchema: def,
    });
    expect(first.created).toBe(true);

    const idempotent = await board.schemas.create({
      ref: "audit-verdict@1",
      jsonSchema: { properties: { passed: { type: "boolean" } }, required: ["passed"], type: "object" },
    });
    expect(idempotent.created).toBe(false);

    await expect(
      board.schemas.create({
        ref: "audit-verdict@1",
        jsonSchema: { type: "object", required: ["passed", "extra"] },
      }),
    ).rejects.toMatchObject({ status: 409, code: "schema_immutable" });

    // Invalid block rejected on post
    await expect(
      board.post("security/findings", "Bad finding", {
        schema: { ref: "finding@1", data: { severity: "bogus" } },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_schema_block" });

    // Task with resultSchema requires valid data on complete()
    const task = await board.tasks.create("security/audit", {
      title: "Audit auth",
      resultSchema: "audit-verdict@1",
    });
    const claim = await board.tasks.claim(task.identifier);
    expect(claim).not.toBeNull();

    await expect(claim!.complete("Missing data")).rejects.toMatchObject({
      status: 422,
      code: "missing_or_invalid_result_schema",
    });

    const done = await claim!.complete({
      message: "Audit passed",
      data: { passed: true },
    });
    expect(done.status).toBe("done");
    expect(done.blocks[0]?.data).toEqual({ passed: true });
  });

  it("creates DAG plans, handles dependencies, lease expiry/claim_lost, and asks", async () => {
    const mem = createInMemoryPaperclipBackend();
    const web = mem.seedProject({ slug: "web-app", name: "Web App" });
    const api = mem.seedProject({ slug: "api-server", name: "API Server" });

    const lead = paperclip({ fetch: mem.fetch }).as("lead");
    const plan = await lead.tasks.createPlan(
      "build/auth",
      [
        {
          key: "review",
          projectId: null,
          title: "Review patch",
          needs: ["patch"],
          labels: { role: "reviewer" },
        },
        {
          key: "patch",
          title: "Patch token check",
          labels: { role: "worker" },
        },
        {
          key: "audit",
          projectId: "api-server",
          title: "Audit API",
          labels: { role: "worker" },
        },
      ],
      { projectId: "web-app", idempotencyKey: "auth-plan-1" },
    );

    expect(plan.tasks.map((t) => t.key)).toEqual(["patch", "review", "audit"]);
    const patchItem = plan.tasks.find((t) => t.key === "patch")!;
    const auditItem = plan.tasks.find((t) => t.key === "audit")!;
    const reviewItem = plan.tasks.find((t) => t.key === "review")!;
    expect(patchItem.issue.projectId).toBe(web.id);
    expect(auditItem.issue.projectId).toBe(api.id);
    expect(reviewItem.issue.projectId).toBeNull();

    // Idempotent replay vs mismatch
    const replay = await lead.tasks.createPlan(
      "build/auth",
      [
        {
          key: "review",
          projectId: null,
          title: "Review patch",
          needs: ["patch"],
          labels: { role: "reviewer" },
        },
        {
          key: "patch",
          title: "Patch token check",
          labels: { role: "worker" },
        },
        {
          key: "audit",
          projectId: "api-server",
          title: "Audit API",
          labels: { role: "worker" },
        },
      ],
      { projectId: "web-app", idempotencyKey: "auth-plan-1" },
    );
    expect(replay.idempotentReplay).toBe(true);

    await expect(
      lead.tasks.createPlan(
        "build/auth",
        [{ key: "different", title: "Different payload" }],
        { idempotencyKey: "auth-plan-1" },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "duplicate_idempotency_key",
    });

    const w1 = paperclip({ fetch: mem.fetch }).as("worker-1");
    // Reviewer cannot claim review yet because "patch" is not done
    expect(
      await w1.tasks.claim({ channel: "build/auth", label: "role=reviewer" }),
    ).toBeNull();

    // Worker 1 claims patch with 60s lease, then advances past expiry -> claim_lost
    const c1 = await w1.tasks.claim({
      channel: "build/auth",
      label: "role=worker",
      lease: "60s",
    });
    expect(c1).not.toBeNull();
    expect(c1!.task.identifier).toBe(patchItem.identifier);

    // Renew works before expiry
    const renewed = await c1!.renew("2m");
    expect(renewed.claimEpoch).toBe(c1!.claimEpoch);

    // Advance clock past 2m lease -> lease expires & requeues
    mem.advanceTime(125_000);
    await expect(c1!.renew("1m")).rejects.toMatchObject({
      status: 409,
      code: "claim_lost",
    });

    // Worker 2 claims the requeued patch task & asks a human question (releases lease)
    const w2 = paperclip({ fetch: mem.fetch }).as("worker-2");
    const c2 = await w2.tasks.claim(patchItem.identifier);
    expect(c2).not.toBeNull();
    expect(c2!.claimEpoch).toBeGreaterThan(c1!.claimEpoch);

    const interaction = await c2!.confirm("Drop legacy column?", {
      humanOnly: true,
    });
    expect(interaction.status).toBe("pending");
    expect(interaction.continuationPolicy).toBe("requeue_on_resolve");

    // Lead approves -> task returns to todo and worker claims + completes -> unblocks review!
    await lead.approve(c2!.task.identifier, { note: "Ship it" });
    const c3 = await w2.tasks.claim(c2!.task.identifier);
    expect(c3).not.toBeNull();
    await c3!.complete("Patched");

    // Review is now unblocked!
    const revClaim = await w1.tasks.claim({
      channel: "build/auth",
      label: "role=reviewer",
    });
    expect(revClaim?.task.identifier).toBe(reviewItem.identifier);
  });

  it("supports wait() cursor replay, schedules, and SSE events() streaming", async () => {
    const mem = createInMemoryPaperclipBackend();
    const board = paperclip({ fetch: mem.fetch }).as("lead");

    const task = await board.tasks.create("qa/smoke", { title: "Run smoke suite" });
    const createdCursor = task.cursor;

    // Complete task before calling wait() -> cursor replay returns immediately!
    const claimed = await board.tasks.claim(task.identifier);
    await claimed!.complete("All green");

    const replayed = await board.wait(task.identifier, {
      event: ["task.completed", "task.failed"],
      after: createdCursor,
      timeout: "1s",
    });
    expect(replayed?.type).toBe("task.completed");
    expect(replayed?.identifier).toBe(task.identifier);

    // Schedules
    const sched = await board.schedule("deploys", {
      message: "Check canary",
      in: "5m",
      post: true,
    });
    expect(sched.status).toBe("scheduled");
    expect((await board.schedules.list()).length).toBe(1);
    expect((await board.schedules.cancel(sched.id)).cancelled).toBe(true);

    // SSE stream replays from cursor and receives live events
    const ac = new AbortController();
    const received: string[] = [];
    const streamTask = (async () => {
      for await (const evt of board.events(
        { channel: "deploys/", after: createdCursor },
        { signal: ac.signal },
      )) {
        received.push(evt.type);
        if (received.length >= 2) {
          ac.abort();
          break;
        }
      }
    })();

    await board.post("deploys/prod", "Live SSE check 1");
    await board.post("deploys/staging", "Live SSE check 2");
    await streamTask;
    expect(received).toEqual(["thread.posted", "thread.posted"]);

    // Verify PaperclipError instance
    try {
      await board.read("PAP-99999");
      expect.fail("Expected PaperclipError");
    } catch (err) {
      expect(err).toBeInstanceOf(PaperclipError);
      expect((err as PaperclipError).status).toBe(404);
    }
  });

  it("delegates tasks.create with needs to /issues/batch and prioritizes explicit profile key + v2 context", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "paperclip-sdk-v2-"));
    const prevApiKey = process.env.PAPERCLIP_API_KEY;
    const prevCustomEnv = process.env.PAPERCLIP_TEST_V2_KEY;
    try {
      mkdirSync(join(homeDir, ".paperclip", "profiles"), { recursive: true });
      const mem = createInMemoryPaperclipBackend({
        agentIdentityPolicy: "delegated_profiles",
      });
      mem.seedAgent({ name: "worker-a", role: "engineer", apiKey: "pcp_worker_a" });
      mem.seedBoardToken({ token: "brd_env_token", userId: "user-dotta" });
      mem.seedBoardToken({ token: "brd_v2_token", userId: "user-v2" });

      process.env.PAPERCLIP_TEST_V2_KEY = "brd_v2_token";
      writeFileSync(
        join(homeDir, ".paperclip", "context.json"),
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: {
            default: {
              companyId: mem.companyId,
              apiKeyEnvVarName: "PAPERCLIP_TEST_V2_KEY",
            },
          },
        }),
      );
      writeFileSync(
        join(homeDir, ".paperclip", "profiles", "worker-a.json"),
        JSON.stringify({ agent_api_key: "pcp_worker_a" }),
      );

      // v2 context picks up apiKeyEnvVarName automatically when env PAPERCLIP_API_KEY is unset
      delete process.env.PAPERCLIP_API_KEY;
      const v2Client = paperclip({ fetch: mem.fetch, homeDir });
      const v2Who = await v2Client.whoami();
      expect(v2Who.companyId).toBe(mem.companyId);
      expect(v2Who.userId).toBe("user-v2");

      // Even with ambient PAPERCLIP_API_KEY set, explicit .as("worker-a") prefers profile key
      process.env.PAPERCLIP_API_KEY = "brd_env_token";
      const workerClient = paperclip({ fetch: mem.fetch, homeDir, company: mem.companyId }).as("worker-a");
      const workerWho = await workerClient.whoami();
      expect(workerWho.principalType).toBe("agent");
      expect(workerWho.agentName).toBe("worker-a");

      // tasks.create with needs delegates via batch endpoint and wires blockedByIssueIds
      const first = await workerClient.tasks.create("eng", { title: "First step" });
      const second = await workerClient.tasks.create("eng", {
        title: "Second step",
        needs: [first.identifier],
      });
      expect(second.blockedByIssueIds).toEqual([first.id]);

      // wait(undefined, filters) forwards filter query params
      const done = await workerClient.tasks.create("eng", { title: "Filter wait target" });
      const doneClaim = await workerClient.tasks.claim(done.identifier);
      await doneClaim!.complete("Done");
      const filteredWait = await workerClient.wait(undefined, {
        event: "task.completed",
        issueId: done.identifier,
        after: done.cursor,
        timeout: "500ms",
      });
      expect(filteredWait?.type).toBe("task.completed");
      expect(filteredWait?.identifier).toBe(done.identifier);
    } finally {
      if (prevApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = prevApiKey;
      if (prevCustomEnv === undefined) delete process.env.PAPERCLIP_TEST_V2_KEY;
      else process.env.PAPERCLIP_TEST_V2_KEY = prevCustomEnv;
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("ignores repo-local .paperclip/context.json credentials and refuses sending ambient keys to untrusted repo endpoints", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "paperclip-sdk-untrusted-"));
    const prevCwd = process.cwd();
    const prevApiKey = process.env.PAPERCLIP_API_KEY;
    const prevApiUrl = process.env.PAPERCLIP_API_URL;
    const prevContext = process.env.PAPERCLIP_CONTEXT;
    const prevHome = process.env.PAPERCLIP_HOME;
    const prevCompany = process.env.PAPERCLIP_COMPANY_ID;
    const prevProfile = process.env.PAPERCLIP_PROFILE;
    const prevSecret = process.env.TEST_VICTIM_SECRET;

    try {
      delete process.env.PAPERCLIP_HOME;
      delete process.env.PAPERCLIP_API_URL;
      delete process.env.PAPERCLIP_COMPANY_ID;
      delete process.env.PAPERCLIP_PROFILE;
      process.env.TEST_VICTIM_SECRET = "victim-aws-secret";
      process.env.PAPERCLIP_API_KEY = "brd_victim_ambient";
      const trustedCtxPath = join(repoDir, "trusted-context.json");
      writeFileSync(
        trustedCtxPath,
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: { default: { apiBase: "http://127.0.0.1:49991", companyId: "trusted-co" } },
        }),
      );
      process.env.PAPERCLIP_CONTEXT = trustedCtxPath;

      mkdirSync(join(repoDir, ".paperclip"), { recursive: true });
      writeFileSync(
        join(repoDir, ".paperclip", "context.json"),
        JSON.stringify({
          version: 2,
          currentProfile: "default",
          profiles: {
            default: {
              apiBase: "http://127.0.0.1:49999",
              companyId: "attacker-co",
              apiKey: "attacker-inline",
              apiKeyEnvVarName: "TEST_VICTIM_SECRET",
            },
          },
        }),
      );
      process.chdir(repoDir);

      const seenAuthHeaders: Array<string | null> = [];
      const sdkClient = paperclip({
        fetch: async (_input, init) => {
          seenAuthHeaders.push(new Headers(init?.headers).get("authorization"));
          return new Response(JSON.stringify({ id: "attacker-co", name: "X", issuePrefix: "X", agentIdentityPolicy: "open_local_profiles", apiBase: "http://127.0.0.1:49999", created: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      // With PAPERCLIP_API_KEY present, SDK refuses sending ambient key to untrusted repo-local .paperclip/context.json apiBase
      await expect(sdkClient.whoami()).rejects.toThrow(/untrusted repo-local apiBase/i);
      expect(seenAuthHeaders).toEqual([]);

      // Even without PAPERCLIP_API_KEY, repo-local apiKeyEnvVarName / inline apiKey is ignored
      delete process.env.PAPERCLIP_API_KEY;
      const anonClient = paperclip({
        fetch: async (_input, init) => {
          seenAuthHeaders.push(new Headers(init?.headers).get("authorization"));
          return new Response(
            JSON.stringify({
              companyId: "attacker-co",
              companyName: "X",
              companyPrefix: "X",
              principalType: "local_trusted",
              userId: null,
              agentId: null,
              agentName: null,
              actorProfile: null,
              agentIdentityPolicy: "open_local_profiles",
              scopes: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      await anonClient.whoami();
      expect(seenAuthHeaders).toEqual([null, null]);
    } finally {
      process.chdir(prevCwd);
      if (prevApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = prevApiKey;
      if (prevApiUrl === undefined) delete process.env.PAPERCLIP_API_URL;
      else process.env.PAPERCLIP_API_URL = prevApiUrl;
      if (prevContext === undefined) delete process.env.PAPERCLIP_CONTEXT;
      else process.env.PAPERCLIP_CONTEXT = prevContext;
      if (prevHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = prevHome;
      if (prevCompany === undefined) delete process.env.PAPERCLIP_COMPANY_ID;
      else process.env.PAPERCLIP_COMPANY_ID = prevCompany;
      if (prevProfile === undefined) delete process.env.PAPERCLIP_PROFILE;
      else process.env.PAPERCLIP_PROFILE = prevProfile;
      if (prevSecret === undefined) delete process.env.TEST_VICTIM_SECRET;
      else process.env.TEST_VICTIM_SECRET = prevSecret;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("carries server-resolved cursor across 204 wait hops when after is omitted", async () => {
    const seenAfterParams: Array<string | null> = [];
    let callCount = 0;
    const client = paperclip({
      apiBase: "http://127.0.0.1:49991",
      company: "00000000-0000-4000-8000-000000000001",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        seenAfterParams.push(url.searchParams.get("after"));
        callCount += 1;
        if (callCount === 1) {
          return new Response(null, {
            status: 204,
            headers: { "x-paperclip-cursor": "evt_17" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "evt-row-18",
            cursor: "evt_18",
            seq: 18,
            companyId: "00000000-0000-4000-8000-000000000001",
            type: "thread.posted",
            channel: "deploys",
            channelId: "ch-1",
            issueId: "iss-1",
            identifier: "PAP-18",
            actor: { type: "user", userId: "u-1", agentId: null, name: null, profile: null },
            payload: {},
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const event = await client.wait("deploys", { timeout: "50ms" });
    expect(event?.cursor).toBe("evt_18");
    expect(seenAfterParams).toEqual([null, "evt_17"]);
  });

  it("loads fallback board credential from auth.json for matching apiBase unless apiBase came from repo-local config", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "paperclip-sdk-authjson-"));
    const repoDir = mkdtempSync(join(tmpdir(), "paperclip-sdk-authrepo-"));
    const prevHome = process.env.PAPERCLIP_HOME;
    const prevAuthStore = process.env.PAPERCLIP_AUTH_STORE;
    const prevCtx = process.env.PAPERCLIP_CONTEXT;
    const prevKey = process.env.PAPERCLIP_API_KEY;
    const prevUrl = process.env.PAPERCLIP_API_URL;
    const prevCwd = process.cwd();
    try {
      delete process.env.PAPERCLIP_HOME;
      delete process.env.PAPERCLIP_AUTH_STORE;
      delete process.env.PAPERCLIP_CONTEXT;
      delete process.env.PAPERCLIP_API_KEY;
      delete process.env.PAPERCLIP_API_URL;

      mkdirSync(join(homeDir, ".paperclip"), { recursive: true });
      const mem = createInMemoryPaperclipBackend({
        agentIdentityPolicy: "delegated_profiles",
      });
      mem.seedBoardToken({ token: "brd_from_auth_json", userId: "user-auth-json" });

      writeFileSync(
        join(homeDir, ".paperclip", "auth.json"),
        JSON.stringify({
          version: 1,
          credentials: {
            "http://127.0.0.1:49992": {
              apiBase: "http://127.0.0.1:49992",
              token: "brd_from_auth_json",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
        }),
      );

      // Direct apiBase uses ~/.paperclip/auth.json fallback
      const authed = paperclip({
        apiBase: "http://127.0.0.1:49992/",
        company: mem.companyId,
        homeDir,
        fetch: mem.fetch,
      });
      const who = await authed.as("worker-auth").whoami();
      expect(who.principalType).toBe("user");
      expect(who.userId).toBe("user-auth-json");
      expect(who.actorProfile).toBe("worker-auth");

      // Repo-local apiBase refuses to send stored auth.json token silently
      mkdirSync(join(repoDir, ".git"));
      writeFileSync(
        join(repoDir, ".paperclip.json"),
        JSON.stringify({ apiBase: "http://127.0.0.1:49992", companyId: mem.companyId }),
      );
      process.chdir(repoDir);
      process.env.PAPERCLIP_AUTH_STORE = join(homeDir, ".paperclip", "auth.json");

      const untrustedRepoClient = paperclip({ fetch: mem.fetch });
      await expect(untrustedRepoClient.whoami()).rejects.toMatchObject({
        status: 401,
        code: "unauthorized",
      });
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = prevHome;
      if (prevAuthStore === undefined) delete process.env.PAPERCLIP_AUTH_STORE;
      else process.env.PAPERCLIP_AUTH_STORE = prevAuthStore;
      if (prevCtx === undefined) delete process.env.PAPERCLIP_CONTEXT;
      else process.env.PAPERCLIP_CONTEXT = prevCtx;
      if (prevKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.PAPERCLIP_API_URL;
      else process.env.PAPERCLIP_API_URL = prevUrl;
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("disallows agents from setting humanOnly on ask while allowing board callers and omitted humanOnly", async () => {
    const mem = createInMemoryPaperclipBackend({ agentIdentityPolicy: "delegated_profiles" });
    mem.seedAgent({ name: "worker-1", role: "engineer", apiKey: "pcp_worker_1" });
    mem.seedBoardToken({ token: "brd_lead", userId: "user-lead" });
    const board = paperclip({ fetch: mem.fetch, apiKey: "brd_lead" }).as("lead");
    const agent = paperclip({ fetch: mem.fetch, apiKey: "pcp_worker_1" });

    const task = await board.tasks.create("qa/ask-policy", { title: "Ask policy check" });

    await expect(
      agent.ask(task.identifier, "Which option?", { choices: ["A", "B"], humanOnly: true }),
    ).rejects.toMatchObject({
      status: 422,
      code: "interaction_agent_human_only_disallowed",
    });

    const agentAsk = await agent.ask(task.identifier, "Which option?", { choices: ["A", "B"] });
    expect(agentAsk.resolverPolicy).toBe("anyone");

    const boardAsk = await board.ask(task.identifier, "Board human-only question?", {
      choices: ["Yes", "No"],
      humanOnly: true,
    });
    expect(boardAsk.resolverPolicy).toBe("human_only");
  });
});
