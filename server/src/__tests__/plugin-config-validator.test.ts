import { describe, expect, it } from "vitest";
import type { JsonSchema } from "@paperclipai/shared";
import { validateInstanceConfig } from "../services/plugin-config-validator.js";

const SECRET_ID = "11111111-1111-4111-8111-111111111111";
const binding = { type: "secret_ref", secretId: SECRET_ID, version: "latest" };

// The shape plugin manifests use: a string field marked as a secret reference.
const schema = {
  type: "object",
  properties: {
    apiKey: { type: "string", title: "API key", format: "secret-ref" },
    region: { type: "string" },
    auth: {
      type: "object",
      properties: { token: { type: "string", format: "secret-ref" } },
      additionalProperties: false,
    },
  },
  required: ["apiKey"],
  additionalProperties: false,
} as unknown as JsonSchema;

describe("validateInstanceConfig secret-ref fields", () => {
  it("accepts the secret_ref binding object the settings form saves for a string secret-ref field", () => {
    const configJson = { apiKey: binding, region: "us", auth: { token: { ...binding, version: 2 } } };
    expect(validateInstanceConfig(configJson, schema)).toEqual({ valid: true });
    // Validation does not rewrite what gets stored or sent to the worker.
    expect(configJson.apiKey).toEqual(binding);
  });

  it("still enforces the rest of the schema around a binding", () => {
    expect(validateInstanceConfig({ apiKey: binding, region: 5 }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/region" }],
    });
    expect(validateInstanceConfig({ region: "us" }, schema).valid).toBe(false);
  });

  it("rejects objects that are not valid secret_ref bindings and objects in ordinary string fields", () => {
    expect(validateInstanceConfig({ apiKey: { type: "secret_ref", secretId: "not-a-uuid" } }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/apiKey", message: "must be string" }],
    });
    expect(validateInstanceConfig({ apiKey: binding, region: binding }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/region", message: "must be string" }],
    });
  });
});

describe("validateInstanceConfig secret-ref array items", () => {
  const arraySchema = {
    type: "object",
    properties: {
      keys: { type: "array", items: { type: "string", format: "secret-ref" } },
      accounts: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, token: { type: "string", format: "secret-ref" } },
          required: ["name", "token"],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  } as unknown as JsonSchema;

  it("accepts bindings the settings form saves in array items and nested array objects", () => {
    const configJson = {
      keys: [binding, { ...binding, version: 3 }],
      accounts: [{ name: "primary", token: binding }],
    };
    expect(validateInstanceConfig(configJson, arraySchema)).toEqual({ valid: true });
    expect(configJson.keys[0]).toEqual(binding);
    expect(configJson.accounts[0]!.token).toEqual(binding);
  });

  it("still rejects malformed bindings and wrong types inside arrays", () => {
    expect(validateInstanceConfig({ keys: [binding, { type: "secret_ref", secretId: "nope" }] }, arraySchema)).toMatchObject({
      valid: false,
      errors: [{ field: "/keys/1", message: "must be string" }],
    });
    expect(validateInstanceConfig({ accounts: [{ name: binding, token: binding }] }, arraySchema)).toMatchObject({
      valid: false,
      errors: [{ field: "/accounts/0/name", message: "must be string" }],
    });
  });
});

describe("validateInstanceConfig secret-ref parsing matches the secrets handler", () => {
  it("rejects a padded secret id that the secrets handler would also refuse", () => {
    expect(validateInstanceConfig({ apiKey: { ...binding, secretId: ` ${SECRET_ID} ` } }, schema)).toMatchObject({
      valid: false,
      errors: [{ field: "/apiKey", message: "must be string" }],
    });
  });
});

describe("validateInstanceConfig agent-ref fields", () => {
  const agentSchema = {
    type: "object",
    properties: { routing: { type: "object", properties: { deliveryAgent: { type: "string", format: "agent-ref" } } } },
  } as unknown as JsonSchema;

  it("accepts the agent ID or name the agent select stores", () => {
    expect(validateInstanceConfig({ routing: { deliveryAgent: SECRET_ID } }, agentSchema)).toEqual({ valid: true });
    expect(validateInstanceConfig({ routing: { deliveryAgent: "Developer" } }, agentSchema)).toEqual({ valid: true });
    expect(validateInstanceConfig({ routing: { deliveryAgent: 5 } }, agentSchema).valid).toBe(false);
  });
});

describe("validateInstanceConfig — x-paperclip UI keywords", () => {
  const annotated = {
    type: "object",
    "x-paperclip-sections": [{ id: "connection", title: "Connection" }],
    "x-paperclip-summary": ["{owner}"],
    properties: {
      authMode: { type: "string", enum: ["token", "connection"], "x-paperclip-section": "connection" },
      connectionId: {
        type: "string",
        "x-paperclip-widget": "connection-picker",
        "x-paperclip-show-when": { field: "authMode", equals: "connection" },
      },
      "x-custom-header": { type: "string" },
      routing: {
        type: "object",
        "x-paperclip-flat": true,
        properties: {
          defaultAgentId: { type: "string", "x-paperclip-deprecated": { replacedBy: "deliveryAgent" } },
          rules: {
            type: "array",
            "x-paperclip-item-title": "{kind}",
            items: { type: "object", "x-paperclip-layout": "row", properties: { kind: { type: "string" } } },
          },
        },
      },
    },
  } as unknown as JsonSchema;

  it("accepts the annotations in strict mode and still validates the values", () => {
    expect(validateInstanceConfig({ authMode: "token", routing: { rules: [{ kind: "label" }] } }, annotated)).toEqual({ valid: true });
    expect(validateInstanceConfig({ authMode: "other" }, annotated).valid).toBe(false);
  });
});
