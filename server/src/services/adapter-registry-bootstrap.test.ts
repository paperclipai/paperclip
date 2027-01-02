import { describe, expect, it } from "vitest";
import { parseAdapterRegistryEnv } from "./adapter-registry-bootstrap.js";
import { isTrackedLocalChildProcessAdapter } from "./adapter-registry-config.js";

const ENTRY = JSON.stringify([
  { adapterType: "opencode_local", runtimeImage: "img", envKeys: ["ANTHROPIC_API_KEY"], allowFqdns: [], probeCommand: ["opencode", "--version"], defaultEnv: { ANTHROPIC_BASE_URL: "http://bifrost:8080" } },
]);

describe("parseAdapterRegistryEnv", () => {
  it("returns null when neither env nor file is set", () => {
    expect(parseAdapterRegistryEnv({})).toBeNull();
  });

  it("parses inline PAPERCLIP_ADAPTERS JSON", () => {
    const r = parseAdapterRegistryEnv({ PAPERCLIP_ADAPTERS: ENTRY });
    expect(r).toHaveLength(1);
    expect(r?.[0].adapterType).toBe("opencode_local");
    expect(r?.[0].enabled).toBe(true);
  });

  it("throws on malformed JSON (fail loud)", () => {
    expect(() => parseAdapterRegistryEnv({ PAPERCLIP_ADAPTERS: "{not json" })).toThrow(
      /PAPERCLIP_ADAPTERS/,
    );
  });

  it("throws on schema-invalid content (fail loud)", () => {
    expect(() =>
      parseAdapterRegistryEnv({ PAPERCLIP_ADAPTERS: JSON.stringify([{ enabled: true }]) }),
    ).toThrow(/PAPERCLIP_ADAPTERS/);
  });
});

describe("isTrackedLocalChildProcessAdapter", () => {
  it("tracks built-in sessioned local adapters without a registry", () => {
    expect(isTrackedLocalChildProcessAdapter("claude_local", {})).toBe(true);
    expect(isTrackedLocalChildProcessAdapter("pi_local", {})).toBe(true);
    expect(isTrackedLocalChildProcessAdapter("http_external", {})).toBe(false);
  });

  it("tracks an external adapter that declares tracksLocalChildProcess", () => {
    const env = {
      PAPERCLIP_ADAPTERS: JSON.stringify([
        { adapterType: "acme_local", tracksLocalChildProcess: true },
      ]),
    };
    expect(isTrackedLocalChildProcessAdapter("acme_local", env)).toBe(true);
  });

  it("does not track an external adapter without the flag", () => {
    const env = {
      PAPERCLIP_ADAPTERS: JSON.stringify([{ adapterType: "acme_api" }]),
    };
    expect(isTrackedLocalChildProcessAdapter("acme_api", env)).toBe(false);
  });

  it("an explicit tracksLocalChildProcess: false does not remove a built-in adapter", () => {
    const env = {
      PAPERCLIP_ADAPTERS: JSON.stringify([
        { adapterType: "codex_local", tracksLocalChildProcess: false },
      ]),
    };
    expect(isTrackedLocalChildProcessAdapter("codex_local", env)).toBe(true);
  });
});
