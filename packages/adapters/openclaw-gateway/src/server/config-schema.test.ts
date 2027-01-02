import { describe, expect, it } from "vitest";
import { getConfigSchema } from "./config-schema.js";

describe("openclaw-gateway getConfigSchema", () => {
  it("marks authToken as a secret field while keeping url required and other fields non-secret", () => {
    const schema = getConfigSchema();
    const byKey = new Map(schema.fields.map((field) => [field.key, field]));

    expect(byKey.get("url")).toMatchObject({
      key: "url",
      type: "text",
      required: true,
    });
    expect(byKey.get("authToken")).toMatchObject({
      key: "authToken",
      type: "text",
      meta: { secret: true },
    });
    expect(byKey.get("password")?.meta?.secret).not.toBe(true);
    expect(byKey.has("devicePrivateKeyPem")).toBe(false);
    expect(byKey.get("url")?.meta?.secret).not.toBe(true);
    expect(byKey.get("paperclipApiUrl")?.meta?.secret).not.toBe(true);
  });
});
