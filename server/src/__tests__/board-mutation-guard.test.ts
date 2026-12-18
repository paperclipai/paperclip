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

    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "http://board.paperclip.example");
    const misconfiguredHttpPublicUrlRes = await request(app)
      .post("/mutate")
      .set("Host", "127.0.0.1")
      .set("X-Forwarded-Host", "board.paperclip.example")
      .set("X-Forwarded-Proto", "https")
      .set("Origin", "http://board.paperclip.example")
      .send({ ok: true });
    expect(misconfiguredHttpPublicUrlRes.status).toBe(403);
  });

  it("validates WebSocket upgrade Origin with trustedWebSocketUpgradeOrigin across TRUST_PROXY and PAPERCLIP_ALLOWED_HOSTNAMES", async () => {
    const checkWsOrigin = (guardModule as Record<string, unknown>).trustedWebSocketUpgradeOrigin as
      | ((req: unknown, opts?: { allowedHostnames?: readonly string[]; trustProxy?: unknown }) => string | null)
      | undefined;
    expect(checkWsOrigin).toEqual(expect.any(Function));

    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://app.paperclip.example");
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "https://app.paperclip.example" } }),
    ).toBe("https://app.paperclip.example");
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "http://localhost:3100" } }),
    ).toBeNull();
    expect(
      checkWsOrigin!({ headers: { host: "app.paperclip.example", origin: "http://app.paperclip.example" } }),
    ).toBeNull();

    vi.unstubAllEnvs();
    vi.stubEnv("TRUST_PROXY", "loopback");
    expect(
      checkWsOrigin!({
        headers: {
          host: "127.0.0.1:3100",
          "x-forwarded-host": "proxy.paperclip.example",
          "x-forwarded-proto": "https",
          origin: "https://proxy.paperclip.example",
        },
        socket: { remoteAddress: "127.0.0.1" },
      }),
    ).toBe("https://proxy.paperclip.example");
    expect(
      checkWsOrigin!({
        headers: {
          host: "127.0.0.1:3100",
          "x-forwarded-host": "proxy.paperclip.example",
          "x-forwarded-proto": "https",
          origin: "http://proxy.paperclip.example",
        },
        socket: { remoteAddress: "127.0.0.1" },
      }),
    ).toBeNull();
    expect(
      checkWsOrigin!({
        headers: {
          host: "internal.service:3100",
          "x-forwarded-host": "spoofed.paperclip.example",
          "x-forwarded-proto": "https",
          origin: "https://spoofed.paperclip.example",
        },
        socket: { remoteAddress: "198.51.100.25" },
      }),
    ).toBeNull();

    vi.stubEnv("PAPERCLIP_ALLOWED_HOSTNAMES", "allowed.paperclip.example, second.paperclip.example");
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "https://allowed.paperclip.example" },
      }),
    ).toBe("https://allowed.paperclip.example");

    vi.unstubAllEnvs();
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://board.paperclip.example:8443");
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "https://board.paperclip.example:8443" },
      }),
    ).toBe("https://board.paperclip.example:8443");
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "https://board.paperclip.example" },
      }),
    ).toBeNull();
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "https://board.paperclip.example:9443" },
      }),
    ).toBeNull();

    vi.unstubAllEnvs();
    vi.stubEnv("BETTER_AUTH_URL", "https://auth-configured.paperclip.example");
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "https://auth-configured.paperclip.example" },
      }),
    ).toBe("https://auth-configured.paperclip.example");
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "http://auth-configured.paperclip.example" },
      }),
    ).toBeNull();
    expect(
      checkWsOrigin!({
        headers: { host: "internal:80", origin: "http://internal:80" },
      }),
    ).toBeNull();

    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const reloadConfig = (guardModule as Record<string, unknown>).reloadStartupOriginConfigFile as () => unknown;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-guard-cfg-"));
    try {
      const cfgPath = path.join(tempDir, "config.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          $meta: { version: 1, updatedAt: "2026-01-01T00:00:00.000Z", source: "configure" },
          database: { mode: "embedded-postgres", embeddedPostgresDataDir: tempDir, embeddedPostgresPort: 54329, backup: { enabled: false, intervalMinutes: 60, retentionDays: 7, dir: tempDir } },
          logging: { mode: "file", logDir: tempDir },
          server: {
            deploymentMode: "authenticated",
            exposure: "private",
            host: "0.0.0.0",
            port: 3100,
            allowedHostnames: ["from-config.paperclip.example"],
            serveUi: true,
          },
          auth: { baseUrlMode: "explicit", publicBaseUrl: "https://public-from-config.paperclip.example:8443", disableSignUp: false },
          storage: { provider: "local_disk", localDisk: { baseDir: tempDir }, s3: { bucket: "b", region: "us-east-1", prefix: "", forcePathStyle: false } },
          secrets: { provider: "local_encrypted", strictMode: false, localEncrypted: { keyFilePath: path.join(tempDir, "master.key") } },
        }),
      );
      vi.unstubAllEnvs();
      vi.stubEnv("PAPERCLIP_CONFIG", cfgPath);
      vi.stubEnv("PAPERCLIP_ALLOWED_HOSTNAMES", "");
      reloadConfig();

      const cfgApp = express();
      cfgApp.use(express.json());
      cfgApp.use((req, _res, next) => {
        req.actor = { type: "board", userId: "user-1", source: "session" };
        next();
      });
      cfgApp.use(boardMutationGuard());
      cfgApp.post("/mutate", (_req, res) => res.status(200).json({ ok: true }));

      const readFileSpy = vi.spyOn(fs.default ?? fs, "readFileSync").mockImplementation(() => {
        throw new Error("EIO: config volume unavailable during request");
      });
      const statSpy = vi.spyOn(fs.default ?? fs, "statSync").mockImplementation(() => {
        throw new Error("EIO: config volume unavailable during request");
      });
      const existsSpy = vi.spyOn(fs.default ?? fs, "existsSync").mockImplementation(() => {
        throw new Error("EIO: config volume unavailable during request");
      });
      try {
        expect(
          checkWsOrigin!({
            headers: { host: "internal:80", origin: "https://from-config.paperclip.example" },
          }),
        ).toBe("https://from-config.paperclip.example");
        expect(
          checkWsOrigin!({
            headers: { host: "internal:80", origin: "https://public-from-config.paperclip.example:8443" },
          }),
        ).toBe("https://public-from-config.paperclip.example:8443");
        expect(
          checkWsOrigin!({
            headers: { host: "internal:80", origin: "https://public-from-config.paperclip.example" },
          }),
        ).toBeNull();

        const noFsMutationRes = await request(cfgApp)
          .post("/mutate")
          .set("Host", "internal:80")
          .set("Origin", "https://from-config.paperclip.example")
          .send({ ok: true });
        expect(noFsMutationRes.status).toBe(200);
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(statSpy).not.toHaveBeenCalled();
        expect(existsSpy).not.toHaveBeenCalled();

        vi.stubEnv("PAPERCLIP_AUTH_BASE_URL_MODE", "auto");
        expect(
          checkWsOrigin!({
            headers: { host: "192.168.1.20:3100", origin: "http://192.168.1.20:3100" },
          }),
        ).toBe("http://192.168.1.20:3100");
        const autoHttpRes = await request(cfgApp)
          .post("/mutate")
          .set("Host", "192.168.1.20:3100")
          .set("Origin", "http://192.168.1.20:3100")
          .send({ ok: true });
        expect(autoHttpRes.status).toBe(200);

        vi.stubEnv("PAPERCLIP_ALLOWED_HOSTNAMES", "   ");
        expect(
          checkWsOrigin!({
            headers: { host: "internal:80", origin: "https://from-config.paperclip.example" },
          }),
        ).toBeNull();
      } finally {
        readFileSpy.mockRestore();
        statSpy.mockRestore();
        existsSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
      reloadConfig();
    }

    vi.unstubAllEnvs();
    const explicitApp = express();
    explicitApp.use(express.json());
    explicitApp.use((req, _res, next) => {
      req.actor = { type: "board", userId: "user-1", source: "session" };
      next();
    });
    explicitApp.use(boardMutationGuard({ allowedHostnames: ["custom-config.paperclip.example"] }));
    explicitApp.post("/mutate", (_req, res) => res.status(200).json({ ok: true }));

    const explicitAllowedRes = await request(explicitApp)
      .post("/mutate")
      .set("Host", "internal.service")
      .set("Origin", "https://custom-config.paperclip.example")
      .send({ ok: true });
    expect(explicitAllowedRes.status).toBe(200);
  });
});
