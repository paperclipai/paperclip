import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInMemoryPaperclipBackend,
  type InMemoryPaperclipBackend,
} from "@paperclipai/shared/sdk";
import { registerBoardCommands } from "../commands/board/index.js";
import {
  buildRecordPropertiesFromFlags,
  parseNaturalKeyFlag,
  parseRecordColumnSpec,
  parseRecordExternalRefFlag,
  parseRecordSortClauses,
  parseRecordWhereClauses,
} from "../commands/board/records-helpers.js";

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

async function startBackendServer(backend: InMemoryPaperclipBackend): Promise<{
  apiBase: string;
  requests: Array<{ method: string; url: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string }> = [];
  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const url = new URL(req.url ?? "/", origin);
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/" });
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

      const response = await backend.fetch(url.toString(), {
        method: req.method,
        headers,
        body:
          req.method !== "GET" && req.method !== "HEAD" && rawBody.length > 0
            ? rawBody.toString("utf8")
            : undefined,
      });

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const text = await response.text();
      res.end(text);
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
    requests,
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
  registerBoardCommands(program);
  return program;
}

describe("pc records CLI parsers", () => {
  it("parses ergonomic column specs for select, status, number, boolean, and relation", () => {
    expect(
      parseRecordColumnSpec("intent:select=informational,commercial,transactional"),
    ).toEqual({
      key: "intent",
      name: "Intent",
      kind: "select",
      config: {
        options: [
          { key: "informational", label: "Informational" },
          { key: "commercial", label: "Commercial" },
          { key: "transactional", label: "Transactional" },
        ],
      },
    });

    expect(
      parseRecordColumnSpec("status:status=candidate,tracking,paused,won"),
    ).toEqual({
      key: "status",
      name: "Status",
      kind: "status",
      config: {
        defaultOptionKey: "candidate",
        options: [
          { key: "candidate", label: "Candidate", group: "not_started" },
          { key: "tracking", label: "Tracking", group: "active" },
          { key: "paused", label: "Paused", group: "active" },
          { key: "won", label: "Won", group: "done" },
        ],
      },
    });

    expect(parseRecordColumnSpec("volume:number")).toEqual({
      key: "volume",
      name: "Volume",
      kind: "number",
    });

    expect(parseRecordColumnSpec("published:boolean!")).toEqual({
      key: "published",
      name: "Published",
      kind: "boolean",
      required: true,
    });

    expect(
      parseRecordColumnSpec("target_queries:relation=aeo/search-queries:many"),
    ).toEqual({
      key: "target_queries",
      name: "Target Queries",
      kind: "relation",
      relationTargetDatabase: "aeo/search-queries",
      config: { cardinality: "many" },
    });
  });

  it("parses --natural-key, --where, --sort, --external-ref, and --set coercion", () => {
    expect(parseNaturalKeyFlag("title,domain")).toEqual({
      useTitleInNaturalKey: true,
      naturalKeyColumns: ["domain"],
    });

    expect(
      parseRecordWhereClauses([
        "status=tracking",
        "volume>=1000",
        "volume<5000",
        "intent!=navigational",
        "title~=orchestration",
        "published=true",
      ]),
    ).toEqual([
      { field: "status", operator: "eq", value: "tracking" },
      { field: "volume", operator: "gte", value: 1000 },
      { field: "volume", operator: "lt", value: 5000 },
      { field: "intent", operator: "neq", value: "navigational" },
      { field: "title", operator: "contains", value: "orchestration" },
      { field: "published", operator: "eq", value: true },
    ]);

    expect(parseRecordSortClauses(["-volume", "title"])).toEqual([
      { field: "volume", direction: "desc" },
      { field: "title", direction: "asc" },
    ]);

    expect(
      parseRecordExternalRefFlag("github:pull_request:42@https://github.com/paperclipai/paperclip/pull/42"),
    ).toEqual({
      provider: "github",
      objectType: "pull_request",
      externalId: "42",
      url: "https://github.com/paperclipai/paperclip/pull/42",
    });

    const props = buildRecordPropertiesFromFlags({
      propsJson: '{"extra":"kept"}',
      setFlags: ["volume=2400", "published=false", "tags=seo,aeo"],
      columns: [
        { key: "volume", kind: "number", config: {} } as never,
        { key: "published", kind: "boolean", config: {} } as never,
        { key: "tags", kind: "multi_select", config: {} } as never,
        { key: "extra", kind: "text", config: {} } as never,
      ],
    });
    expect(props).toEqual({
      extra: "kept",
      volume: 2400,
      published: false,
      tags: ["seo", "aeo"],
    });
  });
});

describe("pc records CLI end-to-end", () => {
  const originalEnv = { ...process.env };
  const cleanupDirs: string[] = [];
  let backend: InMemoryPaperclipBackend;
  let server: {
    apiBase: string;
    requests: Array<{ method: string; url: string }>;
    close: () => Promise<void>;
  };
  let homeDir: string;
  let logs: string[];
  let errs: string[];

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_COMPANY_ID;
    delete process.env.PAPERCLIP_PROFILE;

    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-records-cli-"));
    cleanupDirs.push(homeDir);
    process.env.PAPERCLIP_HOME = homeDir;
    process.env.PAPERCLIP_CONTEXT = path.join(homeDir, "context.json");

    backend = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });
    server = await startBackendServer(backend);

    logs = [];
    errs = [];
    const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(stripAnsi(args.map(String).join(" ")));
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errs.push(stripAnsi(args.map(String).join(" ")));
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

  async function runCli(args: string[]): Promise<{
    exitCode: number;
    stdout: string[];
    stderr: string[];
  }> {
    logs = [];
    errs = [];
    const program = buildTestProgram();
    const finalArgs = [...args, "--api-base", server.apiBase];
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

  it("drives database schema creation, upsert with --body-file, slash-path two-arg get, filter/sort list, and task/relation linking", async () => {
    // Seed tasks PAP-1 and PAP-2
    expect(
      (await runCli(["tasks", "create", "marketing/aeo", "--title", "Write guide", "--as", "lead"]))
        .exitCode,
    ).toBe(0);
    expect(
      (await runCli(["tasks", "create", "marketing/aeo", "--title", "Publish guide", "--as", "lead"]))
        .exitCode,
    ).toBe(0);

    // 1. Create aeo/search-queries and aeo/blog-posts with bidirectional relation
    const createQueries = await runCli([
      "records",
      "db",
      "create",
      "aeo/search-queries",
      "--name",
      "Search Queries",
      "--column",
      "intent:select=informational,commercial,transactional",
      "--column",
      "volume:number",
      "--column",
      "status:status=candidate,tracking,paused,won",
      "--natural-key",
      "title",
      "--instructions",
      "Track target AEO queries.",
      "--company",
      "PAP",
      "--as",
      "seo-lead",
      "--json",
    ]);
    expect(createQueries.exitCode).toBe(0);
    const createdQueriesDb = JSON.parse(createQueries.stdout.join("\n"));
    expect(createdQueriesDb.path).toBe("aeo/search-queries");
    expect(createdQueriesDb.useTitleInNaturalKey).toBe(true);

    const createPosts = await runCli([
      "records",
      "db",
      "create",
      "aeo/blog-posts",
      "--name",
      "Blog Posts",
      "--column",
      "status:status=idea,drafting,in_review,published",
      "--column",
      "published:boolean",
      "--column",
      "target_queries:relation=aeo/search-queries:many",
    ]);
    expect(createPosts.exitCode).toBe(0);

    // Add & update column (--add-option)
    expect(
      (await runCli(["records", "db", "add-column", "aeo/search-queries", "current_rank:number"]))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await runCli([
          "records",
          "db",
          "update-column",
          "aeo/search-queries",
          "intent",
          "--add-option",
          "navigational",
        ])
      ).exitCode,
    ).toBe(0);

    // Inspect JSON Schema via --schema
    const schemaRes = await runCli(["records", "db", "get", "aeo/search-queries", "--schema"]);
    expect(schemaRes.exitCode).toBe(0);
    const jsonSchema = JSON.parse(schemaRes.stdout.join("\n"));
    expect(jsonSchema.properties.intent.enum).toContain("navigational");
    expect(jsonSchema.properties.blog_posts["x-column-kind"]).toBe("relation");

    // 2. Upsert search queries and a blog post with --body-file and --task
    await runCli([
      "records",
      "upsert",
      "aeo/search-queries",
      "--title",
      "open source AI agent orchestration",
      "--set",
      "intent=commercial",
      "--set",
      "volume=2400",
      "--set",
      "current_rank=18",
      "--set",
      "status=tracking",
    ]);
    await runCli([
      "records",
      "upsert",
      "aeo/search-queries",
      "--title",
      "agent control plane",
      "--set",
      "intent=informational",
      "--set",
      "volume=900",
      "--set",
      "status=tracking",
    ]);
    await runCli([
      "records",
      "upsert",
      "aeo/search-queries",
      "--title",
      "legacy workflow engine",
      "--set",
      "intent=informational",
      "--set",
      "volume=5000",
      "--set",
      "status=paused",
    ]);

    const draftPath = path.join(homeDir, "draft.md");
    fs.writeFileSync(
      draftPath,
      "# How to run an autonomous software company\n\nStructured records keep company state durable.",
    );

    const postUpsert = await runCli([
      "records",
      "upsert",
      "aeo/blog-posts",
      "--key",
      "autonomous-company-guide",
      "--title",
      "How to run an autonomous software company",
      "--set",
      "status=drafting",
      "--set",
      "published=false",
      "--set",
      "target_queries=open source AI agent orchestration",
      "--body-file",
      draftPath,
      "--external-ref",
      "cms:article:post-101@https://paperclip.ing/blog/autonomous-company",
      "--task",
      "PAP-1",
      "--json",
    ]);
    expect(postUpsert.exitCode).toBe(0);
    const postPayload = JSON.parse(postUpsert.stdout.join("\n"));
    expect(postPayload.created).toBe(true);
    const postId: string = postPayload.record.id;

    // 3. Filter and sort with `pc records list`
    const listRes = await runCli([
      "records",
      "list",
      "aeo/search-queries",
      "--where",
      "status=tracking",
      "--where",
      "volume>=1000",
      "--sort",
      "-volume",
      "--json",
    ]);
    expect(listRes.exitCode).toBe(0);
    const listJson = JSON.parse(listRes.stdout.join("\n"));
    expect(listJson.records.map((r: { title: string }) => r.title)).toEqual([
      "open source AI agent orchestration",
    ]);

    // 4. Two-arg `<db-path> <record-key>` lookup with slash-path prints properties, relations, linked tasks, and body
    const getTwoArg = await runCli(["records", "get", "aeo/blog-posts", "autonomous-company-guide"]);
    expect(getTwoArg.exitCode).toBe(0);
    const getOutput = getTwoArg.stdout.join("\n");
    expect(getOutput).toContain("How to run an autonomous software company");
    expect(getOutput).toContain("status: drafting");
    expect(getOutput).toContain("open source AI agent orchestration");
    expect(getOutput).toContain("PAP-1");
    expect(getOutput).toContain("Structured records keep company state durable.");

    // Verify URL-encoded slash-path was sent over HTTP
    expect(
      server.requests.some((r) =>
        r.url.includes("/record-databases/aeo%2Fblog-posts/records/autonomous-company-guide"),
      ),
    ).toBe(true);

    // Single-arg `<record-uuid>` lookup also works
    const getByUuid = await runCli(["records", "get", postId, "--json"]);
    expect(getByUuid.exitCode).toBe(0);
    expect(JSON.parse(getByUuid.stdout.join("\n")).id).toBe(postId);

    // 5. Link second task and second query relation, then update with CAS conflict check
    const linkRes = await runCli([
      "records",
      "link",
      "aeo/blog-posts",
      "autonomous-company-guide",
      "--task",
      "PAP-2",
      "--relationship",
      "output",
      "--relation",
      "target_queries=agent control plane",
      "--json",
    ]);
    expect(linkRes.exitCode).toBe(0);
    const linkedRecord = JSON.parse(linkRes.stdout.join("\n"));
    expect(linkedRecord.linkedIssues).toHaveLength(2);
    expect(linkedRecord.properties.target_queries).toHaveLength(2);

    // Stale --expected-generation returns 409 JSON error and exit code 1
    const casConflict = await runCli([
      "records",
      "update",
      "aeo/blog-posts",
      "autonomous-company-guide",
      "--set",
      "published=true",
      "--expected-generation",
      "1",
      "--json",
    ]);
    expect(casConflict.exitCode).toBe(1);
    expect(JSON.parse(casConflict.stderr.join("\n"))).toMatchObject({
      error: "record_generation_conflict",
    });

    // Unlink PAP-1 and list folder subtree
    expect(
      (
        await runCli([
          "records",
          "unlink",
          "aeo/blog-posts",
          "autonomous-company-guide",
          "--task",
          "PAP-1",
        ])
      ).exitCode,
    ).toBe(0);

    const dbListRes = await runCli(["records", "db", "list", "aeo/", "--json"]);
    expect(dbListRes.exitCode).toBe(0);
    const dbListJson = JSON.parse(dbListRes.stdout.join("\n"));
    expect(dbListJson.folders[0]).toMatchObject({
      path: "aeo",
      databaseCount: 2,
      recordCount: 4,
    });

    // 6. Manage private database permissions via `pc records db permissions`
    const setPermsRes = await runCli([
      "records",
      "db",
      "permissions",
      "aeo/blog-posts",
      "--access-mode",
      "restricted",
      "--grant",
      "agent:seo-bot:edit",
      "--grant",
      "user:teammate-1:view",
      "--json",
    ]);
    expect(setPermsRes.exitCode).toBe(0);
    const setPermsJson = JSON.parse(setPermsRes.stdout.join("\n"));
    expect(setPermsJson.accessMode).toBe("restricted");
    expect(setPermsJson.permissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "agent",
          principalId: "seo-bot",
          canRead: true,
          canUpdate: true,
          canManageSchema: false,
        }),
        expect.objectContaining({
          principalType: "user",
          principalId: "teammate-1",
          canRead: true,
          canUpdate: false,
        }),
      ]),
    );

    const getPermsRes = await runCli(["records", "db", "permissions", "aeo/blog-posts", "--json"]);
    expect(getPermsRes.exitCode).toBe(0);
    expect(JSON.parse(getPermsRes.stdout.join("\n")).accessMode).toBe("restricted");

    // 7. Mixed-case `--set Status=...` canonicalizes column key, and `--archive` + `--restore` works by <db> <key>
    const casedSetRes = await runCli([
      "records",
      "update",
      "aeo/blog-posts",
      "autonomous-company-guide",
      "--set",
      "Status=published",
      "--json",
    ]);
    expect(casedSetRes.exitCode).toBe(0);
    expect(JSON.parse(casedSetRes.stdout.join("\n")).properties.status).toBe("published");

    const archiveRes = await runCli([
      "records",
      "update",
      "aeo/blog-posts",
      "autonomous-company-guide",
      "--archive",
      "--json",
    ]);
    expect(archiveRes.exitCode).toBe(0);
    expect(JSON.parse(archiveRes.stdout.join("\n")).archivedAt).not.toBeNull();

    const restoreRes = await runCli([
      "records",
      "update",
      "aeo/blog-posts",
      "autonomous-company-guide",
      "--restore",
      "--json",
    ]);
    expect(restoreRes.exitCode).toBe(0);
    expect(JSON.parse(restoreRes.stdout.join("\n")).archivedAt).toBeNull();

    // 8. An agent switching a database to `--access-mode restricted` via CLI preserves its self-grant without lockout
    backend.setPolicy("delegated_profiles");
    const agent = backend.seedAgent({ name: "cli-agent", apiKey: "pcp_cli_agent" });
    await runCli([
      "records",
      "db",
      "create",
      "aeo/agent-owned",
      "--name",
      "Agent Owned",
      "--api-key",
      "pcp_cli_agent",
    ]);
    const agentRestrictRes = await runCli([
      "records",
      "db",
      "permissions",
      "aeo/agent-owned",
      "--access-mode",
      "restricted",
      "--api-key",
      "pcp_cli_agent",
      "--json",
    ]);
    expect(agentRestrictRes.exitCode).toBe(0);
    const agentPermsJson = JSON.parse(agentRestrictRes.stdout.join("\n"));
    expect(agentPermsJson.effectivePermissions.manage_schema).toBe(true);
    expect(agentPermsJson.permissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "agent",
          principalId: agent.id,
          canManageSchema: true,
        }),
      ]),
    );
  });
});
