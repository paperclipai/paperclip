import type { ToolRiskLevel } from "@paperclipai/shared";

export interface ImgBbToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface ImgBbOperation {
  tool: ImgBbToolDefinition;
  risk: ToolRiskLevel;
}

export const IMGBB_OPERATIONS: readonly ImgBbOperation[] = [
  {
    risk: "write",
    tool: {
      name: "imgbb_upload_image_base64",
      title: "Upload base64 image to ImgBB",
      description:
        "Upload a base64-encoded image to ImgBB and return hosted image and thumbnail URLs (omitting the secret delete_url). Supports optional custom name and auto-expiration in seconds.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["imageBase64"],
        properties: {
          imageBase64: {
            type: "string",
            minLength: 8,
            maxLength: 1300000,
            description:
              "Base64-encoded image payload up to 1,300,000 characters so worst-case form-encoded requests stay within the 4 MiB transport limit (optional data:image/...;base64, prefix is stripped automatically).",
          },
          name: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional image filename without path separators.",
          },
          expiration: {
            type: "integer",
            minimum: 60,
            maximum: 15552000,
            description: "Optional auto-delete lifetime in seconds (60..15552000).",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "write",
    tool: {
      name: "imgbb_upload_image_url",
      title: "Upload image by URL to ImgBB",
      description:
        "Upload an image to ImgBB from a public HTTP(S) URL (pre-dispatch validation blocks non-HTTP(S), credentialed, localhost/local/internal hostnames, and private/reserved IP-literal URLs) and return hosted URLs without delete_url.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["imageUrl"],
        properties: {
          imageUrl: {
            type: "string",
            minLength: 8,
            maxLength: 2048,
            description: "Public HTTP or HTTPS image URL without embedded credentials.",
          },
          name: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional image filename without path separators.",
          },
          expiration: {
            type: "integer",
            minimum: 60,
            maximum: 15552000,
            description: "Optional auto-delete lifetime in seconds (60..15552000).",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  },
];

export const IMGBB_TOOLS: ImgBbToolDefinition[] = IMGBB_OPERATIONS.map((op) => op.tool);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  IMGBB_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function imgBbRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
