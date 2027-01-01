import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AcpRuntimeEvent } from "acpx/runtime";
import { afterEach, describe, expect, it } from "vitest";

import {
  createAcpxInlineImageTracker,
  parseAcpInlineImageUpdate,
} from "./acp-inline-images.js";

const PNG_1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PNG_2 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";

const tempDirs: string[] = [];

async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "acp-inline-images-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sessionUpdate(sessionId: string, update: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  };
}

describe("parseAcpInlineImageUpdate", () => {
  it("accepts base64 raster images and safe URLs, and rejects SVG, unsafe schemes, and malformed data", () => {
    const validPng = parseAcpInlineImageUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data: PNG_1 },
    });
    expect(validPng?.kind).toBe("base64");

    const validResource = parseAcpInlineImageUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "resource",
        resource: { mimeType: "image/webp", blob: PNG_1, uri: "file:///ignored" },
      },
    });
    expect(validResource?.kind).toBe("base64");

    const validUrl = parseAcpInlineImageUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "", mimeType: "", uri: "https://cdn.example.test/a.png" },
    });
    expect(validUrl).toEqual({
      kind: "uri",
      uri: "https://cdn.example.test/a.png",
      origin: {},
    });

    const validAttachmentPath = parseAcpInlineImageUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "", mimeType: "", uri: "/api/attachments/att-1/content" },
    });
    expect(validAttachmentPath?.kind).toBe("uri");

    // Reject SVG, unsafe schemes, empty data, and non-base64 payloads.
    for (const bad of [
      { sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") } },
      { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "", uri: "javascript:alert(1)" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "", uri: "file:///etc/passwd" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "image/png" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "not-valid-base64!!!", mimeType: "image/png" } },
      { sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data: PNG_1 } },
    ]) {
      expect(parseAcpInlineImageUpdate(bad)).toBeNull();
    }
  });
});

describe("createAcpxInlineImageTracker", () => {
  it("interleaves images before text, between text, consecutively, and at the end for any ACP harness", async () => {
    const cwd = await makeWorkspace();
    const tracker = createAcpxInlineImageTracker(cwd);
    tracker.begin("sess-1");

    // Simulate an ACP harness (Codex ACP, Cursor, Gemini, Antigravity, etc.)
    // emitting: image0 -> text1 -> image1 -> image2 -> text2 -> image3
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data: PNG_1 },
    }));
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "First section." },
    }));
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data: PNG_2 },
    }));
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "", mimeType: "", uri: "https://cdn.example.test/mid.png" },
    }));
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Second section." },
    }));
    tracker.observe("inbound", sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "", mimeType: "", uri: "https://cdn.example.test/end.png" },
    }));
    // Ignore updates belonging to another session.
    tracker.observe("inbound", sessionUpdate("sess-other", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "", mimeType: "", uri: "https://cdn.example.test/other.png" },
    }));

    const emitted: string[] = [];
    const acpxTextEvents: AcpRuntimeEvent[] = [
      { type: "text_delta", text: "First section.", stream: "output", tag: "agent_message_chunk" } as AcpRuntimeEvent,
      { type: "text_delta", text: "Second section.", stream: "output", tag: "agent_message_chunk" } as AcpRuntimeEvent,
    ];
    let yieldedTextCount = 0;
    for (const next of acpxTextEvents) {
      for (const img of await tracker.drainReady(yieldedTextCount)) {
        if (img.type === "text_delta") emitted.push(img.text);
      }
      if (next.type === "text_delta") emitted.push(next.text);
      yieldedTextCount += 1;
    }
    for (const img of await tracker.drainRemaining()) {
      if (img.type === "text_delta") emitted.push(img.text);
    }

    expect(emitted).toHaveLength(6);
    expect(emitted[0]).toMatch(/!\[inline-image\.png\]\(\.paperclip\/inline-images\/[a-f0-9]{32}\.png\)/);
    expect(emitted[1]).toBe("First section.");
    expect(emitted[2]).toMatch(/!\[inline-image\.png\]\(\.paperclip\/inline-images\/[a-f0-9]{32}\.png\)/);
    expect(emitted[3]).toContain("![image](https://cdn.example.test/mid.png)");
    expect(emitted[4]).toBe("Second section.");
    expect(emitted[5]).toContain("![image](https://cdn.example.test/end.png)");
    expect(emitted.join("")).not.toContain("other.png");

    // Verify materialized bytes on disk.
    const match = emitted[0]!.match(/\((\.paperclip\/inline-images\/[^)]+)\)/);
    expect(match).not.toBeNull();
    expect(await readFile(join(cwd, match![1]!))).toEqual(Buffer.from(PNG_1, "base64"));
  });

  it("deduplicates replayed identical images within the same messageId", async () => {
    const cwd = await makeWorkspace();
    const tracker = createAcpxInlineImageTracker(cwd);
    tracker.begin("sess-1");

    const img = sessionUpdate("sess-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_1",
      content: { type: "image", mimeType: "image/png", data: PNG_1 },
    });
    tracker.observe("inbound", img);
    tracker.observe("inbound", img);

    const remaining = await tracker.drainRemaining();
    expect(remaining).toHaveLength(1);
  });
});
