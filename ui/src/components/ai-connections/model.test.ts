import { describe, expect, it } from "vitest";
import {
  aiConnectionDisplayLabel,
  aiConnectionProblem,
  defaultAiConnectionName,
  bindingProblem,
  matchesAiRequirement,
  personalAiDefault,
  type AiConnectionSummary,
  type AiConnectionRequirement,
  type AiConnectionBinding,
} from "./model";

const requirement: AiConnectionRequirement = {
  companyId: "company",
  provider: "anthropic",
  method: "subscription",
};
const account: AiConnectionSummary = {
  ...requirement,
  method: "subscription",
  id: "connection",
  grantId: "grant",
  name: "Personal Claude",
  ownership: "personal",
  ownerUserId: "alice",
  status: "connected",
  isDefault: true,
};
const binding: AiConnectionBinding = {
  provider: "anthropic",
  method: "subscription",
  mode: "responsible_user",
};

describe("AI connection selection presentation", () => {
  it("scopes personal defaults to company, user and provider, independently of method", () => {
    for (const change of [
      { companyId: "other" },
      { provider: "openai" as const },
      { ownerUserId: "bob" },
      { ownership: "shared" as const },
    ]) {
      expect(
        personalAiDefault([{ ...account, ...change }], requirement, "alice"),
      ).toBeUndefined();
    }
    expect(personalAiDefault([account], requirement, "alice")).toBe(account);
    const apiDefault = { ...account, method: "api_key" as const };
    expect(personalAiDefault([apiDefault], requirement, "alice")).toBe(apiDefault);
    expect(bindingProblem(binding, requirement, [apiDefault], "alice", "agent")).toBeNull();
  });
  it("retains a revoked default instead of falling back to a healthy account", () => {
    const revoked = { ...account, status: "revoked" as const };
    const alternate = { ...account, id: "alternate", isDefault: false };
    expect(personalAiDefault([alternate, revoked], requirement, "alice")).toBe(
      revoked,
    );
    expect(
      bindingProblem(
        binding,
        requirement,
        [alternate, revoked],
        "alice",
        "agent",
      ),
    ).toContain("Revoked");
  });
  it("does not select another user’s account", () => {
    expect(
      bindingProblem(binding, requirement, [account], "bob", "agent"),
    ).toContain("No connection");
  });
  it("does not infer a default from the first compatible connection", () => {
    expect(
      personalAiDefault(
        [{ ...account, isDefault: false }],
        requirement,
        "alice",
      ),
    ).toBeUndefined();
  });
  it("rejects incompatible bindings without modifying the requirement", () => {
    const original = { ...requirement };
    expect(
      bindingProblem(
        { ...binding, provider: "openai" },
        requirement,
        [account],
        "alice",
        "agent",
      ),
    ).toContain("compatible");
    expect(requirement).toEqual(original);
    expect(
      matchesAiRequirement({ ...account, method: "api_key" }, requirement),
    ).toBe(false);
  });
  it("requires exact grant identity and human access for a legacy personal selection", () => {
    const delegated = {
      provider: "anthropic",
      method: "subscription",
      mode: "delegated",
      connectionId: account.id,
      grantId: account.grantId,
    } as const;
    expect(
      bindingProblem(delegated, requirement, [account], "bob", "agent"),
    ).toContain("not shared with you");
    expect(
      bindingProblem(
        delegated,
        requirement,
        [account],
        "alice",
        "agent",
      ),
    ).toBeNull();
    expect(
      bindingProblem(
        { ...delegated, grantId: "different" },
        requirement,
        [account],
        "alice",
        "agent",
      ),
    ).toContain("no longer available");
  });
  it("does not mistake a personal account for shared", () => {
    expect(
      bindingProblem(
        {
          ...binding,
          method: "subscription",
          mode: "shared",
          connectionId: account.id,
          grantId: account.grantId,
        },
        requirement,
        [account],
        "alice",
        "agent",
      ),
    ).toContain("company-shared");
  });
  it("preserves server-projected eligibility denials", () => {
    expect(
      aiConnectionProblem({
        ...account,
        unavailableReason: "Not in the shared audience",
      }),
    ).toBe("Not in the shared audience");
  });
});

describe("default AI account names", () => {
  it("uses provider and method labels with a personal fallback", () => {
    expect(defaultAiConnectionName("dotta", "anthropic", "api_key")).toBe("dotta's Claude API account");
    expect(defaultAiConnectionName("Dotta", "openai", "subscription")).toBe("Dotta's ChatGPT subscription account");
    expect(defaultAiConnectionName("You", "openai", "api_key")).toBe("My OpenAI API account");
    expect(defaultAiConnectionName(undefined, "openrouter", "api_key")).toBe("My OpenRouter API account");
  });
});

describe("aiConnectionDisplayLabel", () => {
  it("names a subscription by its provider and the signed-in account", () => {
    expect(aiConnectionDisplayLabel({ ...account, provider: "openai", name: "My OpenAI", accountLabel: "ada@example.com", ownerName: "Ada" }))
      .toBe("OpenAI subscription · ada@example.com");
    expect(aiConnectionDisplayLabel({ ...account, name: "Work account", accountLabel: undefined, ownerName: "Ada" }))
      .toBe("Claude subscription · Work account");
  });
  it("keeps the given name of an API key and says when it is shared", () => {
    expect(aiConnectionDisplayLabel({ ...account, method: "api_key", name: "Team Anthropic key", ownership: "shared", ownerName: "Ada" }))
      .toBe("Team Anthropic key · Company shared");
    expect(aiConnectionDisplayLabel({ ...account, method: "api_key", name: "My Claude API", ownerName: "Ada" }))
      .toBe("My Claude API · Ada");
  });
});
