import type { CapabilityJsonValue } from "../mock-core/capability-control-plane-types.js";

/**
 * Mirror of built-in schemas in `packages/shared/src/headless/schemas.ts` (`BUILT_IN_COMPANY_SCHEMAS`)
 * so `@paperclipai/paperclip-runner` remains dependency-free while enforcing identical validation.
 * Verified against `@paperclipai/shared` by `schemas-runner-contract.test.ts`.
 */
export const BUILT_IN_ISSUE_SCHEMAS: Readonly<Record<string, Record<string, CapabilityJsonValue>>> = {
  "git-commit@1": {
    type: "object",
    required: ["sha"],
    additionalProperties: true,
    properties: {
      sha: {
        type: "string",
        pattern: "^[0-9a-fA-F]{7,64}$",
      },
      branch: { type: "string", minLength: 1 },
      repo: { type: "string", minLength: 1 },
      message: { type: "string" },
      filesChanged: { type: "integer", minimum: 0 },
    },
  },
  "pull-request@1": {
    type: "object",
    required: ["url"],
    additionalProperties: true,
    properties: {
      url: { type: "string", pattern: "^https?://" },
      number: { type: "integer", minimum: 1 },
      repo: { type: "string", minLength: 1 },
      title: { type: "string" },
      state: { type: "string", enum: ["open", "draft", "merged", "closed"] },
      branch: { type: "string" },
    },
  },
  "test-report@1": {
    type: "object",
    required: ["passed"],
    additionalProperties: true,
    properties: {
      passed: { type: "boolean" },
      total: { type: "integer", minimum: 0 },
      failed: { type: "integer", minimum: 0 },
      skipped: { type: "integer", minimum: 0 },
      command: { type: "string" },
      summary: { type: "string" },
      failures: {
        type: "array",
        items: {
          type: "object",
          required: ["name"],
          additionalProperties: true,
          properties: {
            name: { type: "string", minLength: 1 },
            message: { type: "string" },
          },
        },
      },
    },
  },
  "finding@1": {
    type: "object",
    required: ["severity", "title"],
    additionalProperties: true,
    properties: {
      severity: {
        type: "string",
        enum: ["critical", "high", "medium", "low", "info"],
      },
      title: { type: "string", minLength: 1, maxLength: 300 },
      summary: { type: "string" },
      path: { type: "string" },
      line: { type: "integer", minimum: 1 },
      category: { type: "string" },
      cve: { type: "string" },
    },
  },
};
