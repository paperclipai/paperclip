import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companies, createDb, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";

const mock = vi.hoisted(() => ({
  token: vi.fn(),
  clone: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("../services/gitlab-project-oauth.js", async load => ({
  ...await load<typeof import("../services/gitlab-project-oauth.js")>(),
  gitlabProjectOAuth: () => ({ accessToken: mock.token }),
}));
vi.mock("../services/gitlab-project-repositories.js", async load => ({
  ...await load<typeof import("../services/gitlab-project-repositories.js")>(),
  cloneGitlabProjects: mock.clone,
}));
vi.mock("../services/secrets.js", async load => {
  const actual = await load<typeof import("../services/secrets.js")>();
  return {
    ...actual,
    secretService: (...args: Parameters<typeof actual.secretService>) => ({
      ...actual.secretService(...args),
      normalizeEnvBindingsForPersistence: vi.fn(async (_companyId: string, env: unknown) => env),
      syncEnvBindingsForTarget: mock.sync,
    }),
  };
});

function appFor(db: ReturnType<typeof createDb>, companyId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: "board", source: "session", userId: "fixture-admin", isInstanceAdmin: true, companyIds: [companyId] };
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use(errorHandler);
  return app;
}

async function withServer(app: ReturnType<typeof appFor>, test: (client: ReturnType<typeof request>) => Promise<void>) {
  const server: Server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    await test(request("http://127.0.0.1:" + address.port));
  } finally {
    server.close();
  }
}

function configure(companyId: string) {
  vi.stubEnv("PAPERCLIP_GITLAB_COMPANY_ID", companyId);
  vi.stubEnv("PAPERCLIP_GITLAB_GROUP", "example");
  vi.stubEnv("PAPERCLIP_GITLAB_CLONE_ROOT", "/tmp/example-checkouts");
  vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_CLIENT_ID", "fixture-client");
  vi.stubEnv("PAPERCLIP_GITLAB_OAUTH_REDIRECT_URI", "https://paperclip.example/api/companies/gitlab-oauth/callback");
  mock.token.mockResolvedValue("fixture-token");
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("offers to reconnect after the GitLab catalog rejects an OAuth token", async () => {
  const companyId = "fixture-company";
  configure(companyId);
  const gitlabFetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", gitlabFetch);
  await withServer(appFor({} as ReturnType<typeof createDb>, companyId), async client => {
    const route = "/api/companies/" + companyId + "/gitlab-project-repositories";
    const denied = await client.get(route);
    expect(denied.status).toBe(200);
    expect(denied.body).toEqual({ enabled: true, connectRequired: true, repositories: [], hasNextPage: false });
    expect((await client.get(route)).status).toBe(422);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GitLab project receipts", () => {
  it("retries secret-binding finalization without cloning again", async () => {
    const database = await startEmbeddedPostgresTestDatabase("gitlab-project-receipts-");
    try {
      const db = createDb(database.connectionString);
      const [company] = await db.insert(companies).values({ name: "OAuth fixture", issuePrefix: "OAUTH" }).returning();
      configure(company.id);
      mock.clone.mockResolvedValue([{
        workspace: {
          name: "example/repository",
          cwd: "/tmp/example-checkouts/repository",
          repoUrl: "https://gitlab.com/example/repository.git",
          repoRef: "main",
          sourceType: "local_path",
          metadata: { gitlabProjectId: "42" },
        },
        discard: vi.fn(async () => {}),
      }]);
      mock.sync.mockRejectedValueOnce(new Error("Temporary binding write failure")).mockResolvedValueOnce([]);
      const env = { EXAMPLE: { type: "secret_ref", secretId: "00000000-0000-4000-8000-000000000001" } };
      const payload = { name: "Receipt fixture", gitlabRepositoryIds: ["42"], idempotencyKey: "fixture-receipt", env };
      await withServer(appFor(db, company.id), async client => {
        const route = "/api/companies/" + company.id + "/projects";
        expect((await client.post(route).send(payload)).status).toBe(500);
        const replay = await client.post(route).send(payload);
        expect(replay.status).toBe(200);
        expect(mock.clone).toHaveBeenCalledTimes(1);
        expect(mock.sync).toHaveBeenCalledTimes(2);
        expect(mock.sync).toHaveBeenLastCalledWith(company.id, { targetType: "project", targetId: replay.body.id }, env);
      });
    } finally {
      await database.cleanup();
    }
  }, 120_000);
});
