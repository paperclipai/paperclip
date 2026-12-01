import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { linearFeedbackService } from "./linear-feedback.js";

function fakeDb(name = "Sebastian"): Db {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: async () => [{ name, email: "s@example.com" }],
  };
  return chain as unknown as Db;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("linearFeedbackService", () => {
  let dir: string;
  const env = { ...process.env };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "pc-feedback-"));
    process.env.PAPERCLIP_FEEDBACK_DIR = dir;
  });

  afterEach(async () => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it("saves locally and says so when no Linear key is set", async () => {
    delete process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const result = await linearFeedbackService(fakeDb()).submit({
        body: "Sidebar flickers",
        pageUrl: "https://paperclip.example/issues",
        attachments: [],
        userId: "u1",
      });
      expect(result.status).toBe("saved");
      const [entry] = await readdir(dir);
      const saved = JSON.parse(await readFile(path.join(dir, entry!, "feedback.json"), "utf8"));
      expect(saved.body).toBe("Sidebar flickers");
      expect(saved.reporter).toBe("Sebastian");
      expect(saved.linear).toBeUndefined();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("uploads attachments and files the issue in Linear", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_test";
    const calls: { url: string; body?: string; headers?: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: typeof init.body === "string" ? init.body : undefined, headers: init.headers as Record<string, string> });
      if (url === "https://upload.example/put") return new Response(null, { status: 200 });
      const { query } = JSON.parse(init.body as string) as { query: string };
      if (query.includes("fileUpload")) {
        return json({ data: { fileUpload: { success: true, uploadFile: { uploadUrl: "https://upload.example/put", assetUrl: "https://assets.example/shot.png", headers: [{ key: "x-amz-acl", value: "private" }] } } } });
      }
      return json({ data: { issueCreate: { success: true, issue: { identifier: "WIN-42", url: "https://linear.app/x/issue/WIN-42" } } } });
    }));

    const result = await linearFeedbackService(fakeDb()).submit({
      body: "**Board** won't scroll\n\nSteps: open it",
      pageUrl: "https://paperclip.example/board",
      pageTitle: "Board",
      viewport: "1440x900",
      attachments: [{ name: "shot.png", contentType: "image/png", dataBase64: Buffer.from("png").toString("base64") }],
      userId: "u1",
    });

    expect(result).toMatchObject({ status: "filed", identifier: "WIN-42" });
    expect(calls[0]!.headers?.authorization).toBe("lin_test");
    expect(calls[1]!.url).toBe("https://upload.example/put");
    expect(calls[1]!.headers?.["x-amz-acl"]).toBe("private");
    const input = JSON.parse(calls[2]!.body!).variables.input;
    expect(input.title).toBe("Board won't scroll");
    expect(input.projectId).toBe("5bcba62c-0efd-4369-bf2c-9c7135d81eb9");
    expect(input.description).toContain("![shot.png](https://assets.example/shot.png)");
    expect(input.description).toContain("[Board](https://paperclip.example/board)");
    expect(input.description).toContain("**From:** Sebastian");
  });

  it("keeps the note saved when Linear refuses the key", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_bad";
    vi.stubGlobal("fetch", vi.fn(async () => json({ errors: [{ message: "Authentication required" }] }, 401)));
    const result = await linearFeedbackService(fakeDb()).submit({ body: "x", pageUrl: "", attachments: [], userId: "u1" });
    expect(result).toMatchObject({ status: "saved" });
    expect((result as { message: string }).message).toContain("Linear refused the key");
  });
});
