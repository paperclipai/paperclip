import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: execFileMock,
}));

const setSource = vi.hoisted(() => vi.fn());
vi.mock("../services/external-inbox/service.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../services/external-inbox/service.js")>()),
  externalInboxService: () => ({ setSource, listSources: vi.fn(async () => []) }),
}));

const { readLinearKey } = await import("../services/external-inbox/linear.js");
const { externalInboxRoutes } = await import("../routes/external-inbox.js");
const { errorHandler } = await import("../middleware/index.js");

type Callback = (error: Error | null, stdout?: string) => void;
/** Answers `security find-generic-password` from a fake Keychain keyed by "service|account". */
function fakeKeychain(items: Record<string, string>) {
  execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: Callback) => {
    const service = args[args.indexOf("-s") + 1];
    const account = args.includes("-a") ? args[args.indexOf("-a") + 1] : "";
    const value = items[`${service}|${account}`];
    if (value) cb(null, `${value}\n`);
    else cb(new Error("not found"));
  });
}

const realPlatform = process.platform;
beforeEach(() => {
  execFileMock.mockReset();
  setSource.mockReset();
  Object.defineProperty(process, "platform", { value: "darwin" });
  delete process.env.PAPERCLIP_LINEAR_API_KEY;
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  delete process.env.PAPERCLIP_LINEAR_API_KEY;
});

describe("readLinearKey", () => {
  it("prefers the env key over any Keychain item", async () => {
    process.env.PAPERCLIP_LINEAR_API_KEY = "env-key";
    fakeKeychain({ "paperclip-linear|a@b.c": "account-key", "paperclip-feedback-linear|": "feedback-key" });
    expect(await readLinearKey("a@b.c")).toBe("env-key");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("uses the account's paperclip-linear item before the feedback key", async () => {
    fakeKeychain({ "paperclip-linear|a@b.c": "account-key", "paperclip-feedback-linear|": "feedback-key" });
    expect(await readLinearKey("a@b.c")).toBe("account-key");
  });

  it("falls back to the feedback key, with no account filter", async () => {
    fakeKeychain({ "paperclip-feedback-linear|": "feedback-key" });
    expect(await readLinearKey("a@b.c")).toBe("feedback-key");
    expect(execFileMock.mock.calls[1][1]).toEqual(["find-generic-password", "-s", "paperclip-feedback-linear", "-w"]);
  });

  it("returns null when no key exists anywhere", async () => {
    fakeKeychain({});
    expect(await readLinearKey("a@b.c")).toBeNull();
  });
});

describe("PUT external-inbox/sources with apiKey", () => {
  function app(isInstanceAdmin = true) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "board", userId: "user-1", source: "session", isInstanceAdmin, companyIds: ["c1"] } as never;
      next();
    });
    server.use("/api", externalInboxRoutes({} as never));
    server.use(errorHandler);
    return server;
  }
  const status = { source: "linear", account: "a@b.c", enabled: true, lastSyncedAt: null, lastError: null, openCount: 0 };

  it("saves the key to the Keychain with execFile and never echoes it", async () => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: Callback) => cb(null, ""));
    setSource.mockResolvedValue(status);
    const res = await request(app())
      .put("/api/companies/c1/external-inbox/sources")
      .send({ source: "linear", account: "a@b.c", enabled: true, apiKey: "lin_api_canary" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("lin_api_canary");
    expect(execFileMock).toHaveBeenCalledWith(
      "security",
      ["add-generic-password", "-U", "-s", "paperclip-linear", "-a", "a@b.c", "-w", "lin_api_canary"],
      expect.anything(),
      expect.any(Function),
    );
    expect(setSource).toHaveBeenCalledWith({ companyId: "c1", userId: "user-1", source: "linear", account: "a@b.c", enabled: true });
  });

  it("hides the key when the Keychain write fails", async () => {
    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: Callback) =>
      cb(new Error(`Command failed: security ${args.join(" ")}`)));
    const res = await request(app())
      .put("/api/companies/c1/external-inbox/sources")
      .send({ source: "linear", account: "a@b.c", enabled: true, apiKey: "lin_api_canary" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain("lin_api_canary");
    expect(setSource).not.toHaveBeenCalled();
  });

  it("connects with no key typed, and refuses a key for other sources or non-admins", async () => {
    setSource.mockResolvedValue(status);
    const plain = await request(app()).put("/api/companies/c1/external-inbox/sources")
      .send({ source: "linear", account: "a@b.c", enabled: true });
    expect(plain.status).toBe(200);
    expect(execFileMock).not.toHaveBeenCalled();

    const gmail = await request(app()).put("/api/companies/c1/external-inbox/sources")
      .send({ source: "gmail", account: "a@b.c", enabled: true, apiKey: "x" });
    expect(gmail.status).toBe(400);

    const notAdmin = await request(app(false)).put("/api/companies/c1/external-inbox/sources")
      .send({ source: "linear", account: "a@b.c", enabled: true, apiKey: "lin_api_canary" });
    expect(notAdmin.status).toBe(403);
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
