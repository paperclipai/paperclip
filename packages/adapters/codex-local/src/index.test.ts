import { describe, expect, it } from "vitest";
import {
  CODEX_CHATGPT_MODEL_REJECTION_RE,
  CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL,
  codexChatGptRetirementForModel,
  codexCliVersionAtLeast,
  codexLocalReasoningEffortsForModel,
  DEFAULT_CODEX_LOCAL_FREE_OR_GO_MODEL,
  DEFAULT_CODEX_LOCAL_MODEL,
  resolveCodexLocalDefaultModelForPlan,
  isCodexLocalFastModeSupported,
  minimumCodexCliVersionForModel,
  models,
  normalizeCodexModel,
  parseCodexCliVersionOutput,
} from "./index.js";

describe("codex model CLI floors", () => {
  it("records the oldest Codex CLI verified to run each gated model with ChatGPT sign-in", () => {
    expect(minimumCodexCliVersionForModel("gpt-6.1-sol")).toBe("0.159.0");
    expect(minimumCodexCliVersionForModel(" gpt-6.1-sol ")).toBe("0.159.0");
    expect(minimumCodexCliVersionForModel("gpt-6-sol")).toBe("0.157.0");
    expect(minimumCodexCliVersionForModel("gpt-6-luna")).toBe("0.157.0");
    // 0.169.1 is the first stable release whose bundled catalog lists GPT-6.2.
    expect(minimumCodexCliVersionForModel("gpt-6.2-sol")).toBe("0.169.1");
    expect(minimumCodexCliVersionForModel("gpt-6.2-astra")).toBe("0.169.1");
    expect(minimumCodexCliVersionForModel("gpt-6.3-astra")).toBe("0.177.3");
  });

  it("gates the default model on its CLI floor and keeps the compatibility fallback floor-free", () => {
    expect(minimumCodexCliVersionForModel(DEFAULT_CODEX_LOCAL_MODEL)).toBe("0.159.0");
    expect(minimumCodexCliVersionForModel(CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL)).toBeNull();
  });

  it.each([CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL, "gpt-5.6", "gpt-6-astra", "gpt-5.5", "custom-model", "", null, undefined])(
    "has no floor for %s so callers skip the version probe", (model) => {
      expect(minimumCodexCliVersionForModel(model)).toBeNull();
    },
  );

  it("records models retired from Codex with ChatGPT sign-in and keeps them selectable for API keys", () => {
    expect(codexChatGptRetirementForModel("gpt-5.5")).toEqual({
      retiredOn: "2026-10-14",
      replacement: "gpt-6.1-sol (gpt-6-luna on Free and Go plans)",
    });
    expect(codexChatGptRetirementForModel(" gpt-5.4 ")).toEqual({ retiredOn: "2026-08-31", replacement: "gpt-6-sol" });
    expect(codexChatGptRetirementForModel("gpt-5.4-mini")).toEqual({ retiredOn: "2026-08-31", replacement: "gpt-6-luna" });
    for (const model of [DEFAULT_CODEX_LOCAL_MODEL, "gpt-6.1-sol", "custom-model", "", null, undefined]) {
      expect(codexChatGptRetirementForModel(model)).toBeNull();
    }
    const modelIds = models.map((model) => model.id);
    expect(modelIds).toEqual(expect.arrayContaining(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"]));
  });

  it("compares stable versions numerically", () => {
    expect(codexCliVersionAtLeast("0.159.0", "0.159.0")).toBe(true);
    expect(codexCliVersionAtLeast("0.160.1", "0.159.0")).toBe(true);
    expect(codexCliVersionAtLeast("1.0.0", "0.159.0")).toBe(true);
    expect(codexCliVersionAtLeast("0.156.1", "0.159.0")).toBe(false);
    expect(codexCliVersionAtLeast("0.16.0", "0.159.0")).toBe(false);
    expect(codexCliVersionAtLeast("", "0.159.0")).toBe(false);
  });

  it.each([
    ["0.164.0-alpha.11.1", "0.157.0", true],
    ["0.157.1-alpha.1", "0.157.0", true],
    ["1.0.0-rc.1", "0.159.0", true],
    ["0.157.0-alpha.1", "0.157.0", false],
    ["0.156.9-alpha.1", "0.157.0", false],
    ["0.164.0-alpha.11.1", "0.164.0", false],
    ["0.164.0", "0.164.0-alpha.1", false],
  ])("compares %s with the stable floor %s", (version, minimum, compatible) => {
    expect(codexCliVersionAtLeast(version, minimum)).toBe(compatible);
  });

  it("parses a single stable or prerelease codex-cli version line", () => {
    expect(parseCodexCliVersionOutput("codex-cli 0.160.0\n")).toBe("0.160.0");
    expect(parseCodexCliVersionOutput("WARNING: PATH unchanged\r\ncodex-cli 0.156.0\r\n")).toBe("0.156.0");
    expect(parseCodexCliVersionOutput("codex-cli 0.164.0-alpha.11.1")).toBe("0.164.0-alpha.11.1");
    expect(parseCodexCliVersionOutput("WARNING: PATH unchanged\r\ncodex-cli 0.166.0-alpha.5.1\r\n")).toBe("0.166.0-alpha.5.1");
    expect(parseCodexCliVersionOutput("codex 0.160.0")).toBeNull();
    expect(parseCodexCliVersionOutput("codex-cli 0.149.0\ncodex-cli 0.160.0")).toBeNull();
    expect(parseCodexCliVersionOutput("")).toBeNull();
    expect(parseCodexCliVersionOutput("codex-cli 0.164.0-alpha.1\ncodex-cli 0.164.0")).toBeNull();
  });

  it.each([
    "0.164.0-",
    "0.164.0-alpha..1",
    "0.164.0-alpha.01",
    "0.164.0-alpha_1",
    "01.164.0",
    "0.0164.0",
    "0.164.00",
    "9007199254740992.0.0",
  ])("rejects malformed version %s", (version) => {
    expect(parseCodexCliVersionOutput(`codex-cli ${version}`)).toBeNull();
    expect(codexCliVersionAtLeast(version, "0.157.0")).toBe(false);
  });

  it("matches the backend's ChatGPT model rejection and captures the model", () => {
    const match = CODEX_CHATGPT_MODEL_REJECTION_RE.exec(
      "{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.\"}}",
    );
    expect(match?.[1]).toBe("gpt-6.1-sol");
    expect(CODEX_CHATGPT_MODEL_REJECTION_RE.test("Model metadata for `gpt-6.1-sol` not found")).toBe(false);
  });
});

describe("codex local adapter metadata", () => {
  it("advertises current Codex-capable OpenAI models without changing the default", () => {
    const modelIds = models.map((model) => model.id);

    // Default to gpt-6.1-sol, half the gpt-5.6-sol price on the reviewed rate card. Bare family
    // aliases such as gpt-5.6 have no Codex metadata, so they are never advertised or the default.
    expect(DEFAULT_CODEX_LOCAL_MODEL).toBe("gpt-6.1-sol");
    expect(CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL).toBe("gpt-5.6-sol");
    // Ordered like the ChatGPT app: newest version first, then by capability within a version (#14878).
    expect(modelIds.slice(0, 16)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
    ]);
    expect(modelIds).not.toContain("gpt-5.6");
    expect(isCodexLocalFastModeSupported(DEFAULT_CODEX_LOCAL_MODEL)).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6-astra")).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6.1-sol")).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6-sol")).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6.2-sol")).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6.2-astra")).toBe(true);
    expect(isCodexLocalFastModeSupported("gpt-6.3-astra")).toBe(true);
    expect(modelIds).not.toContain("gpt-5.3-codex");
    expect(modelIds).not.toContain("gpt-5.3-codex-spark");
  });

  it.each(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", " gpt-6-sol ", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6"])("uses the reasoning efforts advertised for %s", (model) => {
    expect(codexLocalReasoningEffortsForModel(model)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
  });

  it.each(["gpt-5.5", "custom-model"])("preserves legacy efforts for %s", (model) => {
    expect(codexLocalReasoningEffortsForModel(model)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it.each(["gpt-6-luna", "gpt-5.6-luna"])("caps %s at max and supports Fast mode", (model) => {
    expect(codexLocalReasoningEffortsForModel(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(isCodexLocalFastModeSupported(model)).toBe(true);
  });

  it("normalizes the legacy bare gpt-5.6 alias to the concrete gpt-5.6-sol slug", () => {
    expect(normalizeCodexModel("gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizeCodexModel("  gpt-5.6  ")).toBe("gpt-5.6-sol");
    // Concrete slugs and unknown/manual model IDs pass through untouched.
    expect(normalizeCodexModel("gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(normalizeCodexModel("gpt-5.5")).toBe("gpt-5.5");
    expect(normalizeCodexModel("future-model")).toBe("future-model");
    expect(normalizeCodexModel("")).toBe("");
    expect(normalizeCodexModel(null)).toBe("");
  });
});

describe("resolveCodexLocalDefaultModelForPlan", () => {
  it("selects gpt-6-luna for Free and Go plans regardless of casing or whitespace", () => {
    expect(DEFAULT_CODEX_LOCAL_FREE_OR_GO_MODEL).toBe("gpt-6-luna");
    expect(resolveCodexLocalDefaultModelForPlan("free")).toBe("gpt-6-luna");
    expect(resolveCodexLocalDefaultModelForPlan(" go ")).toBe("gpt-6-luna");
    expect(resolveCodexLocalDefaultModelForPlan("GO")).toBe("gpt-6-luna");
  });

  it("keeps DEFAULT_CODEX_LOCAL_MODEL for Plus, Pro, Team, Enterprise, or unknown plans", () => {
    expect(resolveCodexLocalDefaultModelForPlan("plus")).toBe(DEFAULT_CODEX_LOCAL_MODEL);
    expect(resolveCodexLocalDefaultModelForPlan("pro")).toBe(DEFAULT_CODEX_LOCAL_MODEL);
    expect(resolveCodexLocalDefaultModelForPlan("team")).toBe(DEFAULT_CODEX_LOCAL_MODEL);
    expect(resolveCodexLocalDefaultModelForPlan("enterprise")).toBe(DEFAULT_CODEX_LOCAL_MODEL);
    expect(resolveCodexLocalDefaultModelForPlan(null)).toBe(DEFAULT_CODEX_LOCAL_MODEL);
    expect(resolveCodexLocalDefaultModelForPlan(undefined)).toBe(DEFAULT_CODEX_LOCAL_MODEL);
  });
});