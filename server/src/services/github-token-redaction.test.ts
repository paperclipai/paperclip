import { describe, expect, it, vi } from "vitest";
import { createGitHubTokenStreamRedactor, redactGitHubTokenValues } from "./github-token-redaction.js";
vi.mock("../redaction.js", () => ({ REDACTED_EVENT_VALUE: "***REDACTED***" }));
vi.mock("./run-secret-redaction.js", () => ({
  redactRegisteredSecretValues: (value: unknown) => value,
}));
import { createAgentIdentityRedactor } from "./agent-identity-redaction.js";

const masked = "***REDACTED***";
const tokens = ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"].map(prefix => prefix + "synthetic_0123456789_abcdefgh");

describe("GitHub token output redaction", () => {
  it.each(tokens)("masks an unregistered token in nested output: %s", token => {
    const date = new Date(0);
    expect(redactGitHubTokenValues({ output: [token, { text: `token=${token}; done` }], date, count: 2 }))
      .toEqual({ output: [masked, { text: `token=${masked}; done` }], date, count: 2 });
  });
  it.each(tokens)("masks every possible chunk boundary: %s", token => {
    for (let split = 0; split <= token.length; split++) {
      const r = createGitHubTokenStreamRedactor();
      const output = r.chunk("out", `before ${token.slice(0, split)}`)
        + r.chunk("out", `${token.slice(split)}; after!`) + r.finish("out");
      expect(output).toBe(`before ${masked}; after!`);
    }
  });
  it("keeps streams separate and suppresses token bodies without buffering them", () => {
    const r = createGitHubTokenStreamRedactor();
    expect(r.chunk("out", "github_pat_")).toBe(masked);
    expect(r.chunk("err", "plain diagnostic!")).toBe("plain diagnostic!");
    expect(r.chunk("out", "x".repeat(100000))).toBe("");
    expect(r.finish("out")).toBe("");
    expect(r.chunk("out", "next!")).toBe("next!");
  });
  it("masks interrupted token prefixes and preserves unrelated text", () => {
    const r = createGitHubTokenStreamRedactor();
    expect(r.chunk("out", "before github_pa") + r.finish("out")).toBe(`before ${masked}`);
    expect(redactGitHubTokenValues("github.com ordinary identifiers")).toBe("github.com ordinary identifiers");
    expect(r.chunk("out", "github.com ordinary identifiers!") + r.finish("out")).toBe("github.com ordinary identifiers!");
  });
  it("preserves registered-secret matching before token-pattern matching", () => {
    const secret = "private-prefix-github_pat_synthetic_abcdefgh";
    for (let split = 1; split < secret.length; split++) {
      const r = createAgentIdentityRedactor(undefined, [secret]);
      expect(r.chunk("out", secret.slice(0, split)) + r.chunk("out", secret.slice(split)) + r.finish("out"))
        .toBe(masked);
    }
  });
  it("settles interrupted prefixes in provider delta envelopes", () => {
    const r = createAgentIdentityRedactor();
    const payload = { itemId: "item-1", channel: "stdout", text: "github_pa" };
    expect(r.delta("run", payload)).toMatchObject({ text: "" });
    expect(r.settleDeltas("run", { itemId: "item-1" }, false)).toMatchObject({
      outputTails: [{ payload: { text: masked } }],
    });
    expect(r.settleDeltas("run", { itemId: "item-1" }, false)).toEqual({ itemId: "item-1" });
  });
  it("integrates with structured and streamed identity output without secret registration", () => {
    const r = createAgentIdentityRedactor();
    expect(r.redact({ message: tokens[0] })).toEqual({ message: masked });
    expect(r.chunk("stdout", "token=github_pa") + r.chunk("stdout", "t_synthetic_abcdefgh;") + r.finish("stdout"))
      .toBe(`token=${masked};`);
  });
});
