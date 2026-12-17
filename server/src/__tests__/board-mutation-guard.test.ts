import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import * as guardModule from "../middleware/board-mutation-guard.js";
const { boardMutationGuard } = guardModule;

function createApp(
  actorType: "board" | "agent",
  boardSource: "session" | "local_implicit" | "board_key" | "cloud_tenant" = "session",
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actorType === "board"
      ? { type: "board", userId: "board", source: boardSource }
      : { type: "agent", agentId: "agent-1" };
    next();
  });
  app.use(boardMutationGuard());
  app.post("/mutate", (_req, res) => {
    res.status(204).end();
  });
  app.get("/read", (_req, res) => {
    res.status(204).end();
  });
  return app;
}

describe("boardMutationGuard", () => {
  it("allows safe methods for board actor", async () => {
    const app = createApp("board");
    const res = await request(app).get("/read");
    expect([200, 204]).toContain(res.status);
  });

  it("blocks board mutations without trusted origin", () => {
    const middleware = boardMutationGuard();
    const req = {
      method: "POST",
      actor: { type: "board", userId: "board", source: "session" },
      header: () => undefined,
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Board mutation requires trusted browser origin",
    });
  });

  it("allows local implicit board mutations without origin", async () => {
    const app = createApp("board", "local_implicit");
    const res = await request(app).post("/mutate").send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("allows board bearer-key mutations without origin", async () => {
    const app = createApp("board", "board_key");
    const res = await request(app).post("/mutate").send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("allows trusted Cloud tenant mutations without origin", async () => {
    const app = createApp("board", "cloud_tenant");
    const res = await request(app).post("/mutate").send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("allows board mutations from trusted origin", async () => {
    const app = createApp("board");
    const res = await request(app)
      .post("/mutate")
      .set("Origin", "http://localhost:3100")
      .send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("allows board mutations from trusted referer origin", async () => {
    const app = createApp("board");
    const res = await request(app)
      .post("/mutate")
      .set("Referer", "http://localhost:3100/issues/abc")
      .send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("allows HTTPS branch-runtime mutations when forwarded MagicDNS host and non-standard port match", async () => {
    const app = createApp("board");
    app.set("trust proxy", "loopback");
    const res = await request(app)
      .post("/mutate")
      .set("Host", "127.0.0.1")
      .set("X-Forwarded-Host", "branch-runner.tail123.ts.net:42000")
      .set("X-Forwarded-Proto", "https")
      .set("Origin", "https://branch-runner.tail123.ts.net:42000")
      .send({ ok: true });
    expect([200, 204]).toContain(res.status);
  });

  it("ignores x-forwarded-host from an untrusted direct client", async () => {
    const app = createApp("board");
    const res = await request(app)
      .post("/mutate")
      .set("Host", "board.example.test")
      .set("X-Forwarded-Host", "attacker.example.test")
      .set("Origin", "https://attacker.example.test")
      .send({ ok: true });
    expect(res.status).toBe(403);
  });

  it("blocks board mutations when x-forwarded-host does not match origin", async () => {
    const middleware = boardMutationGuard();
    const req = {
      method: "POST",
      actor: { type: "board", userId: "board", source: "session" },
      header: (name: string) => {
        if (name === "host") return "127.0.0.1";
        if (name === "x-forwarded-host") return "10.90.10.20:3443";
        if (name === "origin") return "https://evil.example.com";
        return undefined;
      },
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Board mutation requires trusted browser origin",
    });
  });

  it("does not block authenticated agent mutations", async () => {
    const middleware = boardMutationGuard();
    const req = {
      method: "POST",
      actor: { type: "agent", agentId: "agent-1" },
      header: () => undefined,
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects DEFAULT_DEV_ORIGINS and cleartext http:// host downgrade when PAPERCLIP_PUBLIC_URL is https://", async () => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://app.paperclip.example");
    const app = createApp("board");

    const devOriginRes = await request(app)
      .post("/mutate")
      .set("Host", "app.paperclip.example")
      .set("Origin", "http://localhost:3100")
      .send({ ok: true });
    expect(devOriginRes.status).toBe(403);

    const httpDowngradeRes = await request(app)
      .post("/mutate")
      .set("Host", "app.paperclip.example")
      .set("Origin", "http://app.paperclip.example")
      .send({ ok: true });
    expect(httpDowngradeRes.status).toBe(403);

    const httpsAllowedRes = await request(app)
      .post("/mutate")
      .set("Host", "app.paperclip.example")
      .set("Origin", "https://app.paperclip.example")
      .send({ ok: true });
    expect(httpsAllowedRes.status).toBe(204);
  });

  it("rejects DEFAULT_DEV_ORIGINS and http:// host downgrade when request arrives over trusted HTTPS proxy", async () => {
    const app = createApp("board");
    app.set("trust proxy", "loopback");

    const devOriginRes = await request(app)
      .post("/mutate")
      .set("Host", "127.0.0.1")
      .set("X-Forwarded-Host", "board.paperclip.example")
      .set("X-Forwarded-Proto", "https")
      .set("Origin", "http://127.0.0.1:3100")
      .send({ ok: true });
    expect(devOriginRes.status).toBe(403);

    const downgradeRes = await request(app)
      .post("/mutate")
      .set("Host", "127.0.0.1")
      .set("X-Forwarded-Host", "board.paperclip.example")
      .set("X-Forwarded-Proto", "https")
      .set("Origin", "http://board.paperclip.example")
      .send({ ok: true });
    expect(downgradeRes.status).toBe(403);
  });

  it("validates WebSocket upgrade Origin with trustedWebSocketUpgradeOrigin", () => {
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://app.paperclip.example");
    const checkWsOrigin = (guardModule as Record<string, unknown>).trustedWebSocketUpgradeOrigin as
      | ((req: unknown, opts?: { allowedHostnames?: readonly string[] }) => string | null)
      | undefined;
    expect(checkWsOrigin).toEqual(expect.any(Function));
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "https://app.paperclip.example" } }),
    ).toBe("https://app.paperclip.example");
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "http://localhost:3100" } }),
    ).toBeNull();
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "http://app.paperclip.example" } }),
    ).toBeNull();
    expect(
      checkWsOrigin!({ headers: { host: "internal:3100", origin: "https://custom.paperclip.example" } }, {
        allowedHostnames: ["custom.paperclip.example"],
      }),
    ).toBe("https://custom.paperclip.example");
  });
});
