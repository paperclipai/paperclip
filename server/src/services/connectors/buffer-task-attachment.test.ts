import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readBufferTaskAttachment } from "./buffer-task-attachment.js";

const { decide, getObject, limit } = vi.hoisted(() => ({
  decide: vi.fn(),
  getObject: vi.fn(),
  limit: vi.fn(),
}));
vi.mock("../authorization.js", () => ({ authorizationService: () => ({ decide }) }));
vi.mock("../../storage/index.js", () => ({ getStorageService: () => ({ getObject }) }));

const select = vi.fn(() => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit }) }) }) }));
const db = { select } as unknown as Db;
const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const asset = {
  objectKey: "synthetic-file",
  byteSize: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  name: "fixture.png",
};
const input = {
  companyId: "company",
  issueId: "task",
  actor: { type: "agent" as const, agentId: "agent" },
  attachmentId: "ec31d6ef-11e3-4f0f-8acc-893ad1e7e4dc",
  signal: new AbortController().signal,
};

beforeEach(() => {
  vi.resetAllMocks();
  decide.mockResolvedValue({ allowed: true });
  limit.mockResolvedValue([asset]);
  getObject.mockImplementation(async () => ({ stream: Readable.from([bytes]) }));
});

describe("Buffer task attachment source", () => {
  it("reads and verifies the bounded attachment bytes", async () => {
    await expect(readBufferTaskAttachment(db, input)).resolves.toEqual({ name: "fixture.png", bytes });
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("rejects sources other than task attachment IDs", async () => {
    await expect(readBufferTaskAttachment(db, { ...input, attachmentId: "../fixture.png" })).rejects.toThrow("valid task attachment ID");
    expect(getObject).not.toHaveBeenCalled();
  });

  it("does not read storage when the task is unauthorized or the scoped lookup has no match", async () => {
    decide.mockResolvedValueOnce({ allowed: false });
    await expect(readBufferTaskAttachment(db, input)).rejects.toThrow("unavailable");
    limit.mockResolvedValueOnce([]);
    await expect(readBufferTaskAttachment(db, input)).rejects.toThrow("unavailable");
    expect(getObject).not.toHaveBeenCalled();
  });

  it("rejects a changed byte count or digest", async () => {
    getObject.mockResolvedValueOnce({ stream: Readable.from([Buffer.from("excess")]) });
    await expect(readBufferTaskAttachment(db, input)).rejects.toThrow("size changed");
    getObject.mockResolvedValueOnce({ stream: Readable.from([Buffer.alloc(bytes.length)]) });
    await expect(readBufferTaskAttachment(db, input)).rejects.toThrow("integrity check");
  });
});
