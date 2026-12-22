import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA } from "../../vendor/paperclip-runner/index.js";
import { captureAssignedToolResult } from "./assigned-tool-result-images.js";
import { CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES, RUNNER_TOOL_RESULT_MAX_BYTES, runnerToolResultMaxBytes } from "./runner-tool-results.js";

const io = () => ({
  reserveResponseCapture: vi.fn(async () => async () => {}),
  saveResponse: vi.fn(async (bytes: Buffer) => ({ artifactId: "saved", byteSize: bytes.length })),
});

async function png(width: number, height: number, blockSize: number): Promise<string> {
  const columns = Math.ceil(width / blockSize), rows = Math.ceil(height / blockSize);
  const blocks = await sharp(randomBytes(columns * rows * 3), { raw: { width: columns, height: rows, channels: 3 } })
    .resize(width, height, { kernel: "nearest", fit: "fill" }).png().toBuffer();
  return blocks.toString("base64");
}

type Saved = { schema: string; images: Array<{ data: string; mimeType: string }>; result: { readWith: { tool: string } } };

function gatewayResult(content: Array<Record<string, unknown>>) {
  return {
    content: content.map((block) => block.type === "text" ? block.text : JSON.stringify(block)).join("\n"),
    data: { content, structuredContent: null, isError: false, transport: "mcp_http", spawnedLocalProcess: false },
  };
}

const image = (data: string, mimeType = "image/png") => ({ type: "image", data, mimeType });
const text = (value: string) => ({ type: "text", text: value });

describe("assigned tool result images", () => {
  it("keeps the text path when the provider bridge does not take images", async () => {
    const small = gatewayResult([image(await png(32, 32, 32))]);
    expect(await captureAssignedToolResult(small, io(), "claude")).toBe(small);
    const data = await png(256, 256, 1);
    expect(data.length).toBeGreaterThan(CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES);
    const storage = io();
    const result = gatewayResult([image(data)]);
    const response = await captureAssignedToolResult(result, storage, "claude");
    expect(response).toMatchObject({ artifact: { artifactId: "saved" }, readWith: { tool: "read_tool_result" } });
    expect(response).not.toHaveProperty("schema");
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES);
    expect(storage.saveResponse.mock.calls[0]![0].toString("utf8")).toBe(JSON.stringify(result));
  });

  it("uses the text result when the images cannot be delivered", async () => {
    const jpeg = (await sharp(Buffer.from(await png(32, 32, 8), "base64")).jpeg().toBuffer()).toString("base64");
    const wide = await png(8_001, 4, 8_001);
    for (const block of [image("not base64!"), image("AAAA"), image((await png(32, 32, 8)).slice(0, -1)), image(jpeg), image(wide)]) {
      const result = gatewayResult([text("done"), block]);
      expect(await captureAssignedToolResult(result, io(), "claude", () => true)).toBe(result);
    }
    // Small when encoded, but two of them decode past the result's pixel budget.
    const half = (await sharp({ create: { width: 6_000, height: 3_000, channels: 3, background: "#fff" } })
      .png({ palette: true, compressionLevel: 9 }).toBuffer()).toString("base64");
    const overBudget = gatewayResult([image(half), image(half)]);
    expect(await captureAssignedToolResult(overBudget, io(), undefined, () => true)).toBe(overBudget);
    const claimed = { schema: GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA, result: "text", images: [{ data: "AAAA", mimeType: "image/png" }] };
    expect(await captureAssignedToolResult(claimed, io(), undefined, () => true)).toEqual({ result: claimed });
    const storage = io();
    const tooLarge = gatewayResult([image(await png(1600, 1600, 1))]);
    expect(await captureAssignedToolResult(tooLarge, storage, undefined, () => true)).toMatchObject({ artifact: { artifactId: "saved" }, readWith: { tool: "read_tool_result" } });
    expect(storage.saveResponse.mock.calls[0]![0].toString("utf8")).toBe(JSON.stringify(tooLarge));
  });

  it("delivers an image beside the text of the result without storage", async () => {
    const data = await png(1280, 800, 16);
    expect(Buffer.byteLength(data)).toBeGreaterThan(CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES);
    const storage = io();
    const response = await captureAssignedToolResult(gatewayResult([text("screenshot"), image(data)]), storage, "claude", () => true);
    expect(response).toEqual({
      schema: GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA,
      result: gatewayResult([text("screenshot")]),
      images: [{ data, mimeType: "image/png" }],
    });
    expect(storage.saveResponse).not.toHaveBeenCalled();
  });

  it.each([["claude", 20_000], [undefined, 300_000]] as const)(
    "delivers an image beside long text that is saved (%s)", async (presentation, length) => {
      const data = await png(64, 64, 8);
      const storage = io();
      const response = await captureAssignedToolResult(gatewayResult([text("x".repeat(length)), image(data)]), storage, presentation, () => true) as unknown as Saved;
      expect(response.schema).toBe(GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA);
      expect(response.images).toEqual([{ data, mimeType: "image/png" }]);
      expect(response.result.readWith).toMatchObject({ tool: "read_tool_result" });
      expect(Buffer.byteLength(JSON.stringify(response.result))).toBeLessThanOrEqual(runnerToolResultMaxBytes(presentation, 1));
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(RUNNER_TOOL_RESULT_MAX_BYTES);
      expect(storage.saveResponse.mock.calls[0]![0].toString("utf8")).not.toContain(data.slice(0, 64));
    });
});
