import express from "express";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

const companyA = "22222222-2222-4222-8222-222222222222";
const companyB = "33333333-3333-4333-8333-333333333333";
const pluginId = "11111111-1111-4111-8111-111111111111";
const tempDirs: string[] = [];
let originalNodeEnv: string | undefined;

function createPluginPackage(source = "export default {};\n") {
  const packageRoot = path.join(
    tmpdir(),
    `paperclip-plugin-ui-static-${randomUUID()}`,
  );
  const uiDir = path.join(packageRoot, "dist", "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(path.join(uiDir, "index.js"), source);
  tempDirs.push(packageRoot);
  return packageRoot;
}

function readyPlugin(packageRoot: string) {
  mockRegistry.getById.mockResolvedValue({
    id: pluginId,
    pluginKey: "paperclip.example",
    packageName: "paperclip-plugin-example",
    packagePath: packageRoot,
    version: "1.0.0",
    status: "ready",
    manifestJson: {
      id: "paperclip.example",
      entrypoints: {
        ui: "./dist/ui",
      },
    },
  });
  mockRegistry.getByKey.mockResolvedValue(null);
}

function boardActor(companyIds: string[]) {
  return {
    type: "board",
    userId: "board-user",
    source: "session",
    isInstanceAdmin: false,
    companyIds,
  };
}

async function createApp(actor: Record<string, unknown>) {
  const [{ pluginUiStaticRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/plugin-ui-static.js"),
    import("../middleware/index.js"),
  ]);

  const app = express();
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use(pluginUiStaticRoutes({} as never, { localPluginDir: tmpdir() }));
  app.use(errorHandler);
  return app;
}

describe("plugin UI static route", () => {
  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves built UI assets publicly when no company context is requested", async () => {
    readyPlugin(createPluginPackage("export const marker = 'static-bundle';\n"));
    const app = await createApp({ type: "none", source: "none" });

    const res = await request(app).get(`/_plugins/${pluginId}/ui/index.js`);

    expect(res.status).toBe(200);
    expect(res.text).toContain("static-bundle");
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
  });

  it("returns 404 when the manifest ui entrypoint escapes the package root", async () => {
    const packageRoot = createPluginPackage();
    const outsideDir = path.join(
      tmpdir(),
      `paperclip-plugin-ui-outside-${randomUUID()}`,
    );
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret\n");
    tempDirs.push(outsideDir);
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      packageName: "paperclip-plugin-example",
      packagePath: packageRoot,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "paperclip.example",
        entrypoints: {
          ui: outsideDir,
        },
      },
    });
    mockRegistry.getByKey.mockResolvedValue(null);
    const app = await createApp({ type: "none", source: "none" });

    const res = await request(app).get(`/_plugins/${pluginId}/ui/secret.txt`);

    expect(res.status).toBe(404);
    expect(res.text).not.toContain("top-secret");
  });

  it.each([200, 404])("resolves plugin keys without querying the UUID column (%s)", async (status) => {
    readyPlugin(createPluginPackage("export const marker = 'key-bundle';\n"));
    const plugin = await mockRegistry.getById();
    mockRegistry.getById.mockClear();
    mockRegistry.getById.mockRejectedValue(Object.assign(new Error("Failed query"), {
      cause: Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" }),
    }));
    mockRegistry.getByKey.mockResolvedValue(status === 200 ? plugin : null);
    const app = await createApp({ type: "none", source: "none" });

    const res = await request(app).get("/_plugins/paperclip.example/ui/index.js");

    expect(res.status).toBe(status);
    if (status === 200) expect(res.text).toContain("key-bundle");
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockRegistry.getByKey).toHaveBeenCalledWith("paperclip.example");
  });

  it("preserves key fallback for UUID-shaped plugin keys", async () => {
    readyPlugin(createPluginPackage("export const marker = 'fallback-bundle';\n"));
    const plugin = await mockRegistry.getById();
    mockRegistry.getById.mockResolvedValue(null);
    mockRegistry.getByKey.mockResolvedValue(plugin);
    const app = await createApp({ type: "none", source: "none" });

    const res = await request(app).get(`/_plugins/${pluginId}/ui/index.js`);

    expect(res.status).toBe(200);
    expect(res.text).toContain("fallback-bundle");
    expect(mockRegistry.getByKey).toHaveBeenCalledWith(pluginId);
  });

  it("requires authentication before reading company-scoped devUiUrl config", async () => {
    readyPlugin(createPluginPackage());
    const app = await createApp({ type: "none", source: "none" });

    const res = await request(app)
      .get(`/_plugins/${pluginId}/ui/index.js`)
      .query({ companyId: companyA });

    expect(res.status).toBe(401);
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
  });

  it("rejects cross-company companyId before reading devUiUrl config", async () => {
    readyPlugin(createPluginPackage());
    const app = await createApp(boardActor([companyA]));

    const res = await request(app)
      .get(`/_plugins/${pluginId}/ui/index.js`)
      .query({ companyId: companyB });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/does not have access/i);
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
  });

  it("proxies devUiUrl only after company access succeeds", async () => {
    process.env.NODE_ENV = "development";
    readyPlugin(createPluginPackage());
    mockRegistry.getConfig.mockResolvedValue({
      configJson: {
        devUiUrl: "http://localhost:5173/",
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response("hot bundle", {
      status: 200,
      headers: { "content-type": "application/javascript" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const app = await createApp(boardActor([companyA]));

    const res = await request(app)
      .get(`/_plugins/${pluginId}/ui/index.js`)
      .query({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(res.text).toBe("hot bundle");
    expect(mockRegistry.getConfig).toHaveBeenCalledWith(pluginId, companyA);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:5173/index.js",
      expect.objectContaining({ signal: expect.any(Object) }),
    );
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("emits X-Content-Type-Options: nosniff and enables wildcard CORS and .map files only in explicit development mode", async () => {
    const packageRoot = createPluginPackage("export const marker = 'prod-bundle';\n");
    writeFileSync(path.join(packageRoot, "dist", "ui", "index.js.map"), '{"version":3}');
    readyPlugin(packageRoot);

    process.env.NODE_ENV = "development";
    const devApp = await createApp({ type: "none", source: "none" });
    const devJs = await request(devApp).get(`/_plugins/${pluginId}/ui/index.js`).expect(200);
    expect(devJs.headers["x-content-type-options"]).toBe("nosniff");
    expect(devJs.headers["access-control-allow-origin"]).toBe("*");

    const devMap = await request(devApp).get(`/_plugins/${pluginId}/ui/index.js.map`).expect(200);
    expect(devMap.headers["x-content-type-options"]).toBe("nosniff");
    expect(devMap.text).toContain('"version":3');

    delete process.env.NODE_ENV;
    const packagedApp = await createApp({ type: "none", source: "none" });
    const packagedJs = await request(packagedApp).get(`/_plugins/${pluginId}/ui/index.js`).expect(200);
    expect(packagedJs.headers["x-content-type-options"]).toBe("nosniff");
    expect(packagedJs.headers["access-control-allow-origin"]).toBeUndefined();

    const packagedMap = await request(packagedApp).get(`/_plugins/${pluginId}/ui/index.js.map`).expect(404);
    expect(packagedMap.body).toEqual({ error: "File not found" });

    process.env.NODE_ENV = "production";
    const prodApp = await createApp({ type: "none", source: "none" });
    const prodJs = await request(prodApp).get(`/_plugins/${pluginId}/ui/index.js`).expect(200);
    expect(prodJs.headers["x-content-type-options"]).toBe("nosniff");
    expect(prodJs.headers["access-control-allow-origin"]).toBeUndefined();

    const prodMap = await request(prodApp).get(`/_plugins/${pluginId}/ui/index.js.map`).expect(404);
    expect(prodMap.body).toEqual({ error: "File not found" });
  });
});

describe("resolvePluginUiDir", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function loadResolver() {
    const { resolvePluginUiDir } = await import("../routes/plugin-ui-static.js");
    return resolvePluginUiDir;
  }

  function createNodeModulesPackage(packageName: string) {
    const localPluginDir = path.join(
      tmpdir(),
      `paperclip-plugin-ui-resolve-${randomUUID()}`,
    );
    const packageRoot = path.join(
      localPluginDir,
      "node_modules",
      ...packageName.split("/"),
    );
    const uiDir = path.join(packageRoot, "dist", "ui");
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(path.join(uiDir, "index.js"), "export default {};\n");
    tempDirs.push(localPluginDir);
    return { localPluginDir, packageRoot, uiDir };
  }

  function createOutsideDir() {
    const outsideDir = path.join(
      tmpdir(),
      `paperclip-plugin-ui-outside-${randomUUID()}`,
    );
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret\n");
    tempDirs.push(outsideDir);
    return outsideDir;
  }

  it("resolves a normal ui entrypoint inside the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir, uiDir } = createNodeModulesPackage(
      "paperclip-plugin-example",
    );

    expect(
      resolvePluginUiDir(localPluginDir, "paperclip-plugin-example", "./dist/ui"),
    ).toBe(uiDir);
  });

  it("resolves a scoped package ui entrypoint inside the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir, uiDir } = createNodeModulesPackage("@scope/example");

    expect(
      resolvePluginUiDir(localPluginDir, "@scope/example", "./dist/ui"),
    ).toBe(uiDir);
  });

  it("rejects an absolute ui entrypoint outside the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir } = createNodeModulesPackage("paperclip-plugin-example");
    const outsideDir = createOutsideDir();

    expect(
      resolvePluginUiDir(localPluginDir, "paperclip-plugin-example", outsideDir),
    ).toBeNull();
  });

  it("rejects a relative ui entrypoint that traverses outside the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir, packageRoot } = createNodeModulesPackage(
      "paperclip-plugin-example",
    );
    const outsideDir = createOutsideDir();
    const traversal = path.relative(packageRoot, outsideDir);
    expect(traversal.startsWith("..")).toBe(true);

    expect(
      resolvePluginUiDir(localPluginDir, "paperclip-plugin-example", traversal),
    ).toBeNull();
  });

  it("rejects a symlinked ui directory that points outside the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir, uiDir } = createNodeModulesPackage(
      "paperclip-plugin-example",
    );
    const outsideDir = createOutsideDir();
    rmSync(uiDir, { recursive: true, force: true });
    symlinkSync(outsideDir, uiDir, "dir");

    expect(
      resolvePluginUiDir(localPluginDir, "paperclip-plugin-example", "./dist/ui"),
    ).toBeNull();
  });

  it("rejects a sibling-prefix bypass of the package root", async () => {
    const resolvePluginUiDir = await loadResolver();
    const { localPluginDir } = createNodeModulesPackage("pkg");
    const siblingRoot = path.join(localPluginDir, "node_modules", "pkg-evil");
    mkdirSync(siblingRoot, { recursive: true });

    expect(
      resolvePluginUiDir(localPluginDir, "pkg", "../pkg-evil"),
    ).toBeNull();
  });
});
