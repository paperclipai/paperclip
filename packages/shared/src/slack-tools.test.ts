import { describe, expect, it } from "vitest";
import { SLACK_TOOLS } from "./slack-tools.js";

const postMessage = SLACK_TOOLS.find((tool) => tool.name === "slack_post_message")!;
const base = {
  channel: "C012AB3CD",
  text: "Daily report",
  idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
};
const table = {
  type: "table",
  column_settings: [{ is_wrapped: true }, { align: "right" }],
  rows: [
    [
      { type: "raw_text", text: "Page" },
      { type: "raw_text", text: "Clicks" },
    ],
    [
      { type: "raw_text", text: "/home" },
      { type: "raw_number", number: 42 },
    ],
  ],
};

describe("slack_post_message blocks", () => {
  it("accepts display blocks and passes their fields through unchanged", () => {
    const blocks = [
      { type: "header", text: { type: "plain_text", text: "Report" } },
      table,
      { type: "divider" },
      { type: "context", elements: [{ type: "mrkdwn", text: "Source: GSC" }] },
      {
        type: "section",
        text: { type: "mrkdwn", text: "Top page" },
        accessory: { type: "image", image_url: "https://example.com/chart.png", alt_text: "Chart" },
      },
    ];
    expect(postMessage.schema.parse({ ...base, blocks })).toEqual({ ...base, blocks });
  });

  it("keeps text required when blocks are supplied", () => {
    const { text: _text, ...withoutText } = base;
    expect(postMessage.schema.safeParse({ ...withoutText, blocks: [table] }).success).toBe(false);
  });

  it("refuses interactive, input and untyped blocks and interactive section accessories", () => {
    for (const block of [
      { type: "actions", elements: [] },
      { type: "input", label: { type: "plain_text", text: "Name" }, element: {} },
      { text: { type: "plain_text", text: "No type" } },
      {
        type: "section",
        text: { type: "mrkdwn", text: "Approve?" },
        accessory: { type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" },
      },
      { type: "section", text: { type: "mrkdwn", text: "Pick" }, accessory: { type: "static_select", options: [] } },
    ])
      expect(postMessage.schema.safeParse({ ...base, blocks: [block] }).success).toBe(false);
  });

  it("refuses an empty array and more than 50 blocks", () => {
    expect(postMessage.schema.safeParse({ ...base, blocks: [] }).success).toBe(false);
    const divider = { type: "divider" };
    expect(postMessage.schema.safeParse({ ...base, blocks: Array(50).fill(divider) }).success).toBe(true);
    expect(postMessage.schema.safeParse({ ...base, blocks: Array(51).fill(divider) }).success).toBe(false);
  });

  it("refuses blocks that serialize to more than 40,000 characters", () => {
    const section = (length: number) => ({ type: "section", text: { type: "mrkdwn", text: "x".repeat(length) } });
    const overhead = JSON.stringify([section(0)]).length;
    expect(postMessage.schema.safeParse({ ...base, blocks: [section(40_000 - overhead)] }).success).toBe(true);
    expect(postMessage.schema.safeParse({ ...base, blocks: [section(40_001 - overhead)] }).success).toBe(false);
  });

  it("publishes blocks only in the post_message input schema", () => {
    const properties = postMessage.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(postMessage.inputSchema.required).toEqual(["channel", "text", "idempotencyKey"]);
    expect(properties.blocks).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        required: ["type"],
        properties: {
          type: { enum: ["table", "header", "section", "divider", "context", "rich_text", "markdown"] },
        },
      },
    });
    expect(postMessage.description).toContain("blocks");
    for (const tool of SLACK_TOOLS.filter((tool) => tool !== postMessage))
      expect(Object.keys(tool.inputSchema.properties as object)).not.toContain("blocks");
  });
});
