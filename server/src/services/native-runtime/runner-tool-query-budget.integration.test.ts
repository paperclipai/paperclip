import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { activityLog, companies, companySkills, companySkillSources, documents, heartbeatRuns, issueDocuments, issues, projectSkillSources } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRunnerApiTestServer } from "../../__tests__/helpers/runner-api-server.js";
import { documentService } from "../documents.js";
import { documentAnnotationService } from "../document-annotations.js";
import { createDocumentAnchorSelector, projectMarkdownToText, resolveProjectionRange } from "@paperclipai/shared";
import { createArtifactInstaller, createPluginArtifactInstaller } from "./artifact-transfer.js";
import { SemanticToolOutcomeUnknownError } from "../../vendor/paperclip-runner/index.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

// The authority binds the run with one joined heartbeat_runs/issues/agents read.
const RUN_BIND = /from "heartbeat_runs" inner join "issues"/;
const isAuthorityBind = (query: string) => RUN_BIND.test(query) && !/ for (?:no key )?update/.test(query);

describe("runner tool query budget", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  const oldSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    server = await startRunnerApiTestServer();
  }, 60000);
  afterAll(async () => {
    await server?.close();
    if (oldSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = oldSecret;
  });

  async function measuredAuthority(extra: Record<string, unknown> = {}) {
    const f = await server.fixture({ connectionScenario: "fresh" });
    const queries: string[] = [];
    const db = drizzle(server.db.$client, { schema: server.db._.fullSchema, logger: { logQuery: query => queries.push(query) } }) as typeof server.db;
    const authority = new PaperclipRunnerToolAuthority(db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      runId: f.runId, apiUrl: f.apiUrl, storage: f.storage, apiToolsEnabled: true, ...extra });
    const execute = async (tool: string, args: object) => {
      queries.length = 0;
      const result = await authority.execute({ tool, callId: randomUUID(), arguments: args }) as any;
      return { result, queries: [...queries] };
    };
    return { f, authority, execute };
  }

  it("binds once and classifies skill visibility in one read for assigned skills", async () => {
    const f0 = await server.fixture();
    const companyId = f0.companyId;
    // A projects-scoped source with no project binding hides its skills.
    const [hiddenSource] = await server.db.insert(companySkillSources).values({ companyId, repositoryUrl: "https://example.invalid/h",
      fullName: "fixture/hidden", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(companySkills).values([
      { companyId, key: "fixture/visible", slug: "visible", name: "Visible", markdown: "# Visible" },
      { companyId, key: "fixture/hidden", slug: "hidden", name: "Hidden", markdown: "# Hidden", accessSourceId: hiddenSource.id },
    ]);
    const skill = (key: string) => ({ key, runtimeName: key.split("/")[1], versionId: randomUUID(),
      bundle: { rootPath: "/nonexistent/bundle/root", digest: "d", manifestDigest: "m" } });
    const queries: string[] = [];
    const db = drizzle(server.db.$client, { schema: server.db._.fullSchema, logger: { logQuery: query => queries.push(query) } }) as typeof server.db;
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId: f0.agentId, issueId: f0.issueId, runId: f0.runId,
      apiUrl: f0.apiUrl, storage: f0.storage, apiToolsEnabled: true,
      runtimeContext: { skills: [skill("fixture/visible"), skill("fixture/hidden"), skill("fixture/unknown")] } as never });

    const listed = await authority.execute({ tool: "list_assigned_skills", callId: randomUUID(), arguments: {} }) as Array<{ key: string }>;
    // Hidden company skills are withheld; an assigned key with no company row is kept.
    expect(listed.map(entry => entry.key)).toEqual(["fixture/visible", "fixture/unknown"]);
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
    expect(queries.filter(query => /from "company_skills"/.test(query))).toHaveLength(1);

    queries.length = 0;
    const denied = await authority.execute({ tool: "read_assigned_skill", callId: randomUUID(), arguments: { skill: "fixture/hidden" } });
    expect(denied).toMatchObject({ outcome: "failed", code: "runner_skill_not_assigned" });
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
  });

  it("searches skills with one source read per visibility check", async () => {
    const { f, execute } = await measuredAuthority();
    const [boundSource] = await server.db.insert(companySkillSources).values({ companyId: f.companyId, repositoryUrl: "https://example.invalid/b",
      fullName: "fixture/bound", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(projectSkillSources).values({ companyId: f.companyId, projectId: f.projectId, sourceId: boundSource.id,
      repositoryUrl: "https://example.invalid/b", trackingRef: "main", active: true, status: "ready" });
    const [hiddenSource] = await server.db.insert(companySkillSources).values({ companyId: f.companyId, repositoryUrl: "https://example.invalid/h",
      fullName: "fixture/hidden", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(companySkills).values([
      { companyId: f.companyId, key: "fixture/open-helper", slug: "open-helper", name: "Open helper", markdown: "# Open" },
      { companyId: f.companyId, key: "fixture/bound-helper", slug: "bound-helper", name: "Bound helper", markdown: "# Bound", accessSourceId: boundSource.id },
      { companyId: f.companyId, key: "fixture/hidden-helper", slug: "hidden-helper", name: "Hidden helper", markdown: "# Hidden", accessSourceId: hiddenSource.id },
    ]);
    const { result, queries } = await execute("search_skills", { query: "helper" });
    expect(result.skills.map((skill: { key: string }) => skill.key).sort()).toEqual(["fixture/bound-helper", "fixture/open-helper"]);
    // Visibility is checked before and after the read. Each check reads the
    // sources with their bound projects in one query.
    expect(queries.filter(query => isAuthorityBind(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "company_skills"/s.test(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "company_skill_sources"/s.test(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "project_skill_sources" where/s.test(query))).toHaveLength(0);
  });

  it("downloads an artifact with four authority checks and two host commands", async () => {
    const phases: string[] = [];
    const runner = { execute: async (input: { args?: string[] }) => {
      phases.push(JSON.parse(input.args!.at(-1)!).phase);
      return { exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, pid: null, startedAt: null };
    } };
    const { f, execute } = await measuredAuthority({ executionTargetKind: "remote", workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createArtifactInstaller("/remote/workspace", runner) });
    const bytes = Buffer.from("API escape hatch fixture\n");
    const { result, queries } = await execute("download_artifact", { artifactId: f.artifactId, destination: "sample-copy.txt",
      byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(result).toMatchObject({ outcome: "completed", artifactId: f.artifactId });
    expect(phases).toEqual(["prepare", "commit"]);
    // Before the storage read, after it, and after each host command.
    const binds = queries.flatMap((query, index) => isAuthorityBind(query) ? [index] : []);
    expect(binds).toHaveLength(4);
    // The check the installer reuses follows the "started" audit insert, so
    // no wait separates it from the installer's first host write.
    const startedAudit = queries.findIndex(query => /^insert into "activity_log"/.test(query));
    expect(startedAudit).toBeGreaterThan(binds[0]!);
    expect(startedAudit).toBeLessThan(binds[1]!);
  });

  it("records a refused download and runs no host command when authority ends during the storage read", async () => {
    const phases: string[] = [];
    const runner = { execute: async (input: { args?: string[] }) => {
      phases.push(JSON.parse(input.args!.at(-1)!).phase);
      return { exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, pid: null, startedAt: null };
    } };
    const f = await server.fixture({ connectionScenario: "fresh" });
    // The run is cancelled while storage returns the artifact.
    const storage = Object.create(f.storage) as typeof f.storage;
    storage.getObject = async (...args: Parameters<typeof f.storage.getObject>) => {
      await server.db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
      return f.storage.getObject(...args);
    };
    const authority = new PaperclipRunnerToolAuthority(server.db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      runId: f.runId, apiUrl: f.apiUrl, storage, apiToolsEnabled: true, executionTargetKind: "remote", workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createArtifactInstaller("/remote/workspace", runner) });
    const bytes = Buffer.from("API escape hatch fixture\n");
    await expect(authority.execute({ tool: "download_artifact", callId: randomUUID(), arguments: { artifactId: f.artifactId,
      destination: "sample-copy.txt", byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } })).rejects.toThrow();
    expect(phases).toEqual([]);
    const audits = await server.db.select({ details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "runner.artifact_install")));
    expect(audits.map(row => (row.details as { outcome?: string }).outcome).sort()).toEqual(["refused", "started"]);
  });

  it("settles unconfirmed plugin download_artifact failures as ordinary errors instead of leaving MCP calls unsettled", async () => {
    const { f, authority } = await measuredAuthority({
      executionTargetKind: "remote",
      workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createPluginArtifactInstaller(async () => {
        throw new Error("plugin rejected hidden path");
      }),
    });
    const bytes = Buffer.from("API escape hatch fixture\n");
    const error = await authority.execute({
      tool: "download_artifact",
      callId: randomUUID(),
      arguments: {
        artifactId: f.artifactId,
        destination: ".standup-tmp/mine.json",
        byteSize: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }).catch(err => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SemanticToolOutcomeUnknownError);
    expect((error as { code?: unknown }).code).not.toBe("semantic_tool_outcome_unknown");
    expect((error as Error).message).toContain("artifact_install_unconfirmed");
    expect((error as Error).message).toContain("hidden directory");
    const audits = await server.db.select({ details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "runner.artifact_install")));
    expect(audits.map(row => (row.details as { outcome?: string }).outcome).sort()).toEqual(["started", "unconfirmed"]);
  });

  it("settles unconfirmed commit failures and missing plugin destinations without SemanticToolOutcomeUnknownError", async () => {
    const bytes = Buffer.from("API escape hatch fixture\n");
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const missingRun = await measuredAuthority({
      executionTargetKind: "remote",
      workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createPluginArtifactInstaller(async () => "missing"),
    });
    const missingErr = await missingRun.authority.execute({
      tool: "download_artifact",
      callId: randomUUID(),
      arguments: { artifactId: missingRun.f.artifactId, destination: "missing-dir/mine.json", byteSize: bytes.length, sha256 },
    }).catch(err => err);
    expect(missingErr).toBeInstanceOf(Error);
    expect(missingErr).not.toBeInstanceOf(SemanticToolOutcomeUnknownError);
    expect((missingErr as Error).message).toBe("artifact_install_missing");

    const commitFailRunner = {
      execute: async (input: { args?: string[] }) => {
        const phase = JSON.parse(input.args!.at(-1)!).phase;
        if (phase === "commit") throw new Error("transport lost after commit");
        return { exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, pid: null, startedAt: null };
      },
    };
    const commitRun = await measuredAuthority({
      executionTargetKind: "remote",
      workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createArtifactInstaller("/remote/workspace", commitFailRunner),
    });
    const commitErr = await commitRun.authority.execute({
      tool: "download_artifact",
      callId: randomUUID(),
      arguments: { artifactId: commitRun.f.artifactId, destination: "visible/mine.json", byteSize: bytes.length, sha256 },
    }).catch(err => err);
    expect(commitErr).toBeInstanceOf(Error);
    expect(commitErr).not.toBeInstanceOf(SemanticToolOutcomeUnknownError);
    expect((commitErr as { code?: unknown }).code).not.toBe("semantic_tool_outcome_unknown");
    expect((commitErr as Error).message).toContain("artifact_install_unconfirmed");
    expect((commitErr as Error).message).not.toContain("hidden directory");
  });

  it("binds once for get_identity", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("get_identity", {});
    expect(result).toMatchObject({ agent: { id: f.agentId }, responsibleUser: { id: f.responsibleUserId } });
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
  });

  it("authorizes the bind from its own rows instead of re-reading them", async () => {
    const { execute } = await measuredAuthority();
    // The first bind learns the run's responsible user; later binds also
    // evaluate task privacy inside the bind read.
    await execute("list_documents", {});
    const { queries } = await execute("list_documents", {});
    for (const reread of [
      /from "agents" where "agents"\."id" = \$1/, /from "companies" where "companies"\."id" = \$1/,
      /from "projects" where "projects"\."id" = \$1/, /from "heartbeat_runs" where "heartbeat_runs"\."id" = \$1/,
      /^select "id" from "user" where/, /from "issues" where \(?"issues"\."id" = \$1/,
    ]) expect(queries.filter(query => reread.test(query)), String(reread)).toEqual([]);
    // Bind, budget policies, and the tool's own document read.
    expect(queries.length).toBeLessThanOrEqual(4);
  });

  it("still refuses a private task its responsible user cannot read, before and after the bind learns that user", async () => {
    const { f, execute } = await measuredAuthority();
    await execute("list_documents", {});
    await server.db.update(issues).set({ visibility: "private" }).where(eq(issues.id, f.issueId));
    await expect(execute("list_documents", {})).rejects.toThrow("paperclip_runner_task_unavailable");
    // A fresh authority has not seen the responsible user yet.
    const fresh = new PaperclipRunnerToolAuthority(server.db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      runId: f.runId, apiUrl: f.apiUrl, storage: f.storage, apiToolsEnabled: true });
    await expect(fresh.execute({ tool: "list_documents", callId: randomUUID(), arguments: {} })).rejects.toThrow("paperclip_runner_task_unavailable");
    await server.db.update(issues).set({ visibility: "open" }).where(eq(issues.id, f.issueId));
  });

  it("binds a script's nested calls once each and polls its stop state without full binds", async () => {
    const { execute } = await measuredAuthority({ codeModeEnabled: true });
    const { result, queries } = await execute("run_paperclip_script", { readOnly: true,
      code: "const [a, b, c] = await Promise.all([paperclip.get_identity({}), paperclip.list_documents({}), paperclip.read_document({ key: 'notes' })]); return [!!a.agent, b.documents.length > 0, c.document.key];" });
    expect(result).toMatchObject({ result: [true, true, "notes"] });
    // The script's own bind plus one per nested call; the stop-state checks
    // before each nested call read only the run's status and the task's mode.
    const stopState = (query: string) => /^select "heartbeat_runs"\."status", "heartbeat_runs"\."runtime_mode", .*?"heartbeat_runs"\."result_json".*?, "issues"\."work_mode"/s.test(query);
    expect(queries.filter(query => RUN_BIND.test(query) && !stopState(query))).toHaveLength(4);
    expect(queries.filter(stopState).length).toBeGreaterThanOrEqual(3);
  });

  it("stops a script that makes no tool calls when its company is paused", async () => {
    const { f, execute } = await measuredAuthority({ codeModeEnabled: true });
    const started = Date.now();
    let paused: Promise<unknown> = Promise.resolve();
    const pause = setTimeout(() => {
      // Drizzle builders run only when awaited.
      paused = server.db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.companyId)).then(() => undefined);
    }, 300);
    try {
      await expect(execute("run_paperclip_script", { readOnly: true, timeoutMs: 20_000, code: "while (true) {}" }))
        .rejects.toThrow("Company or budget authority unavailable");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      clearTimeout(pause);
      await paused;
      await server.db.update(companies).set({ status: "active" }).where(eq(companies.id, f.companyId));
    }
  }, 30_000);

  it("binds a read API call once before dispatch and once after the response", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("call_api", { operationId: "GET /api/issues/{id}", pathParams: { id: f.blockerId } });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(queries.filter(query => isAuthorityBind(query))).toHaveLength(2);

    const document = await execute("read_task_document", { taskId: f.issueId, key: "notes" });
    expect(document.result).toMatchObject({ ok: true, status: 200, data: { key: "notes" } });
    expect(document.queries.filter(query => isAuthorityBind(query))).toHaveLength(2);
  });

  it("gives a task document read the text of its open review comments", async () => {
    const { f, execute } = await measuredAuthority();
    const document = (await documentService(server.db).getIssueDocumentByKey(f.issueId, "notes", { companyId: f.companyId }))!;
    const projection = projectMarkdownToText(document.body!);
    const start = projection.text.indexOf("silver-wren");
    await documentAnnotationService(server.db).createThread(f.issueId, "notes", {
      baseRevisionId: document.latestRevisionId!, baseRevisionNumber: document.latestRevisionNumber!,
      selector: createDocumentAnchorSelector(projection, resolveProjectionRange(projection, start, start + "silver-wren".length)!),
      body: "Say that the code is for the whole team, not per person.",
    }, { actorType: "user", actorId: "reviewer", userId: "reviewer" });

    const { result } = await execute("read_task_document", { taskId: f.issueId, key: "notes" });
    expect(result.data.annotations).toEqual([expect.objectContaining({
      selectedText: "silver-wren",
      comments: [expect.objectContaining({ body: "Say that the code is for the whole team, not per person." })],
    })]);
  });

  it("does not re-bind a saved API read before its immediately granted capture slot", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("save_api_response", { operationId: "GET /api/issues/{id}", pathParams: { id: f.blockerId } });
    expect(result).toMatchObject({ ok: true, status: 200, artifact: { artifactId: expect.any(String) } });
    expect(queries.filter(query => isAuthorityBind(query))).toHaveLength(2);
  });

  it("binds a task comment before its receipt, before dispatch, and after the response", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("comment_on_task", { taskId: f.blockerId, body: "Budget fixture comment." });
    expect(result).toMatchObject({ ok: true, status: 201 });
    expect(queries.filter(query => isAuthorityBind(query))).toHaveLength(3);
  });

  it("scopes active-task document reads to the run's company", async () => {
    const { f, execute } = await measuredAuthority();
    const read = await execute("read_document", { key: "notes" });
    expect(read.result).toMatchObject({ document: { key: "notes" } });
    const documentRead = read.queries.find(query => /from "issue_documents"/.test(query))!;
    expect(documentRead).toMatch(/"issue_documents"\."company_id" = \$/);
    const listed = await execute("list_documents", {});
    expect(listed.result.documents.map((document: { key: string }) => document.key)).toContain("notes");
    expect(listed.queries.find(query => /from "issue_documents"/.test(query))).toMatch(/"issue_documents"\."company_id" = \$/);

    // A company filter withholds a link whose company does not match.
    const service = documentService(server.db);
    expect(await service.getIssueDocumentByKey(f.issueId, "notes", { companyId: f.foreignCompanyId })).toBeNull();
    expect(await service.getIssueDocumentByKey(f.issueId, "notes", { companyId: f.companyId })).toMatchObject({ key: "notes" });
  });

  it("finds the existing document by company, issue and key when writing", async () => {
    const { f, execute } = await measuredAuthority();
    const current = await documentService(server.db).getIssueDocumentByKey(f.issueId, "notes");
    const written = await execute("write_document", { key: "notes", title: "Fixture notes", body: "Updated body.",
      baseRevisionId: current!.latestRevisionId, idempotencyKey: randomUUID() });
    expect(written.result).toMatchObject({ disposition: "applied", created: false, document: { key: "notes", body: "Updated body." } });
    const existingRead = written.queries.find(query => /from "issue_documents" inner join "documents"/.test(query))!;
    expect(existingRead).toMatch(/"issue_documents"\."company_id" = \$/);
    const [link] = await server.db.select().from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(eq(issueDocuments.issueId, f.issueId));
    expect(link.documents.latestBody).toBe("Updated body.");
  });
});
