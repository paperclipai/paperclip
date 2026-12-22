import express from "express";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockExperimental = vi.hoisted(() => vi.fn());

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: mockExperimental }),
}));

type Actor = Record<string, unknown>;

async function createApp(actor: Actor) {
  vi.resetModules();
  const [{ errorHandler }, { filesystemRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/filesystem.js") as Promise<typeof import("../routes/filesystem.js")>,
  ]);
  const app = express();
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", filesystemRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const admin = { type: "board", userId: "user-1", source: "session", isInstanceAdmin: true, companyIds: ["company-1"] };

describe("filesystem directory routes", () => {
  let root: string;
  let home: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-fs-")));
    home = path.join(root, "home");
    await fs.mkdir(path.join(home, "Zebra"), { recursive: true });
    await fs.mkdir(path.join(home, "apple"));
    await fs.mkdir(path.join(home, "Banana"));
    await fs.mkdir(path.join(home, ".secret"));
    await fs.writeFile(path.join(home, "notes.txt"), "text");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    mockExperimental.mockReset();
    mockExperimental.mockResolvedValue({});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("refuses an unauthenticated request with 401", async () => {
    const app = await createApp({ type: "none", source: "none" });
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(401);
  });

  it("refuses an agent actor with 403", async () => {
    const app = await createApp({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" });
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(403);
  });

  it("refuses a board user who is not an instance admin", async () => {
    const app = await createApp({ ...admin, isInstanceAdmin: false });
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(403);
  });

  it("allows the local implicit board actor", async () => {
    const app = await createApp({ type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true });
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(200);
  });

  it("refuses when the instance runs agents only in the managed sandbox", async () => {
    mockExperimental.mockResolvedValue({ enableManagedSandboxOnly: true });
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(403);
    expect(res.body.details.code).toBe("host_folders_unavailable");
  });

  it("lists the home folder by default, sorted, folders only, without hidden folders", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.path).toBe(home);
    expect(res.body.home).toBe(home);
    expect(res.body.parent).toBe(root);
    expect(res.body.truncated).toBe(false);
    expect(res.body.entries.map((entry: { name: string }) => entry.name)).toEqual(["apple", "Banana", "Zebra"]);
    expect(res.body.entries[0].path).toBe(path.join(home, "apple"));
  });

  it("includes hidden folders when asked", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: home, showHidden: "true" });
    expect(res.status).toBe(200);
    expect(res.body.entries.map((entry: { name: string }) => entry.name)).toEqual([".secret", "apple", "Banana", "Zebra"]);
  });

  it("refuses a relative path", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: "relative/dir" });
    expect(res.status).toBe(422);
    expect(res.body.details.code).toBe("path_not_absolute");
  });

  it("refuses a path with a null byte", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: `${home}/a\0b` });
    expect(res.status).toBe(422);
    expect(res.body.details.code).toBe("invalid_path");
  });

  it("refuses a path longer than 4096 characters with 400", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: `/${"a".repeat(4096)}` });
    expect(res.status).toBe(400);
    expect(Array.isArray(res.body.details)).toBe(true);
  });

  it("refuses an invalid showHidden value with 400", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ showHidden: "maybe" });
    expect(res.status).toBe(400);
  });

  it("returns 403 folder_permission_denied when the folder cannot be read", async () => {
    const error = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(error);
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: home });
    expect(res.status).toBe(403);
    expect(res.body.details.code).toBe("folder_permission_denied");
  });

  it("returns 422 folder_unreadable for another read failure", async () => {
    const error = Object.assign(new Error("loop"), { code: "ELOOP" });
    vi.spyOn(fs, "realpath").mockRejectedValueOnce(error);
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: home });
    expect(res.status).toBe(422);
    expect(res.body.details.code).toBe("folder_unreadable");
  });

  it("returns 422 folder_unreadable when the folder disappears after it is resolved", async () => {
    const error = Object.assign(new Error("io"), { code: "EIO" });
    vi.spyOn(fs, "stat").mockRejectedValueOnce(error);
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: home });
    expect(res.status).toBe(422);
    expect(res.body.details.code).toBe("folder_unreadable");
  });

  it("returns 404 for a missing path", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: path.join(home, "missing") });
    expect(res.status).toBe(404);
    expect(res.body.details.code).toBe("folder_not_found");
  });

  it("returns 422 when the path is a file", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: path.join(home, "notes.txt") });
    expect(res.status).toBe(422);
    expect(res.body.details.code).toBe("not_a_directory");
  });

  it("resolves a symlinked path to its real folder and lists symlinks to folders only", async () => {
    await fs.mkdir(path.join(root, "target", "inner"), { recursive: true });
    await fs.symlink(path.join(root, "target"), path.join(home, "link-to-folder"));
    await fs.symlink(path.join(home, "notes.txt"), path.join(home, "link-to-file"));
    await fs.symlink(path.join(home, "gone"), path.join(home, "dangling"));
    const app = await createApp(admin);

    const listing = await request(app).get("/api/filesystem/directories").query({ path: home });
    const names = listing.body.entries.map((entry: { name: string }) => entry.name);
    expect(names).toContain("link-to-folder");
    expect(names).not.toContain("link-to-file");
    expect(names).not.toContain("dangling");

    const through = await request(app).get("/api/filesystem/directories").query({ path: path.join(home, "link-to-folder") });
    expect(through.status).toBe(200);
    expect(through.body.path).toBe(path.join(root, "target"));
    expect(through.body.parent).toBe(root);
    expect(through.body.entries.map((entry: { name: string }) => entry.name)).toEqual(["inner"]);
  });

  it("opens a folder whose name ends in a space exactly as given", async () => {
    await fs.mkdir(path.join(home, "work "));
    await fs.mkdir(path.join(home, "work", "other"), { recursive: true });
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: path.join(home, "work ") });
    expect(res.status).toBe(200);
    expect(res.body.path).toBe(path.join(home, "work "));
    expect(res.body.entries).toEqual([]);
  });

  it("bounds the number of concurrent symlink checks", async () => {
    const many = path.join(root, "links");
    await fs.mkdir(many);
    await fs.mkdir(path.join(root, "dest"));
    await Promise.all(Array.from({ length: 80 }, (_, index) => fs.symlink(path.join(root, "dest"), path.join(many, `l${index}`))));
    let active = 0;
    let peak = 0;
    const realStat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation(async (target, options) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try { return await realStat(target, options as never); } finally { active -= 1; }
    });
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: many });
    expect(res.body.entries).toHaveLength(80);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
  });

  it("gives up with folder_unreadable when the host does not answer in time", async () => {
    vi.resetModules();
    vi.spyOn(fs, "readdir").mockImplementation(() => new Promise(() => {}));
    const { listDirectories } = await import("../services/directory-browser.js");
    await expect(listDirectories({ path: home, deadlineMs: 20 })).rejects.toMatchObject({ details: { code: "folder_unreadable" } });
  });

  it("refuses new reads while earlier reads that timed out are still running", async () => {
    vi.resetModules();
    vi.spyOn(fs, "readdir").mockImplementation(() => new Promise(() => {}));
    const { listDirectories } = await import("../services/directory-browser.js");
    await expect(listDirectories({ path: home, deadlineMs: 10 })).rejects.toMatchObject({ details: { code: "folder_unreadable" } });
    await expect(listDirectories({ path: home, deadlineMs: 10 })).rejects.toMatchObject({ details: { code: "folder_unreadable" } });
    await expect(listDirectories({ path: home, deadlineMs: 10 })).rejects.toMatchObject({ status: 429, details: { code: "folder_reads_busy" } });
  });

  it("returns a null parent at the filesystem root", async () => {
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: path.parse(root).root });
    expect(res.status).toBe(200);
    expect(res.body.parent).toBeNull();
  });

  it("bounds the number of entries and reports truncation", async () => {
    const many = path.join(root, "many");
    await fs.mkdir(many);
    await Promise.all(Array.from({ length: 1005 }, (_, index) => fs.mkdir(path.join(many, `d${String(index).padStart(4, "0")}`))));
    const app = await createApp(admin);
    const res = await request(app).get("/api/filesystem/directories").query({ path: many });
    expect(res.body.entries).toHaveLength(1000);
    expect(res.body.truncated).toBe(true);
    expect(res.body.entries[0].name).toBe("d0000");
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("returns 403 for an unreadable folder", async () => {
    const locked = path.join(home, "locked");
    await fs.mkdir(locked);
    await fs.chmod(locked, 0o000);
    try {
      const app = await createApp(admin);
      const res = await request(app).get("/api/filesystem/directories").query({ path: locked });
      expect(res.status).toBe(403);
      expect(res.body.details.code).toBe("folder_permission_denied");
    } finally {
      await fs.chmod(locked, 0o700);
    }
  });
});
