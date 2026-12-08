import { describe, expect, it } from "vitest";
import {
  OPENCODE_PERMISSION_RULES_ENV,
  openCodePermissionConfig,
  parseOpenCodePermissionRules,
  parseOpenCodePermissionRulesEnvironment,
} from "./opencode-permission-rules.js";

describe("OpenCode permission rules", () => {
  it("keeps documented keys, actions and pattern order", () => {
    const rules = parseOpenCodePermissionRules({
      bash: [{ pattern: "*", action: "ask" }, { pattern: "git status *", action: "allow" }, { pattern: "rm *", action: "deny" }],
      edit: "deny",
      webfetch: "allow",
    });
    expect(rules).toEqual({ bash: [{ pattern: "*", action: "ask" }, { pattern: "git status *", action: "allow" }, { pattern: "rm *", action: "deny" }], edit: "deny", webfetch: "allow" });
    expect((rules.bash as { pattern: string }[]).map(rule => rule.pattern)).toEqual(["*", "git status *", "rm *"]);
  });

  it("keeps list order in OpenCode's config even when a broad rule is shorter", () => {
    // Postgres jsonb would sort these object keys by length and flip which rule wins.
    const rules = parseOpenCodePermissionRules({ bash: [
      { pattern: "*", action: "allow" },
      { pattern: "gh api repos/*/pulls*", action: "allow" },
      { pattern: "gh api * -X*", action: "ask" },
      { pattern: "gh api * -X DELETE*", action: "deny" },
    ], webfetch: "ask" });
    const config = openCodePermissionConfig(rules);
    expect(config).toEqual({ bash: { "*": "allow", "gh api repos/*/pulls*": "allow", "gh api * -X*": "ask", "gh api * -X DELETE*": "deny" }, webfetch: "ask" });
    expect(Object.keys(config.bash as object)).toEqual(["*", "gh api repos/*/pulls*", "gh api * -X*", "gh api * -X DELETE*"]);
  });

  it.each([
    [[], "must be an object"],
    [null, "must be an object"],
    [{ "*": "allow" }, "is set by Paperclip Runner"],
    [{ question: "deny" }, "is set by Paperclip Runner"],
    [{ external_directory: { "/**": "allow" } }, "is set by Paperclip Runner"],
    [{ "paperclip_*": "deny" }, "is set by Paperclip Runner"],
    [{ doom_loop: "allow" }, "is not a supported OpenCode permission"],
    [{ bash: "yes" }, "must be allow, ask, or deny"],
    [{ bash: ["allow"] }, "must be { pattern, action }"],
    [{ bash: { "*": "ask", "git status *": "allow" } }, "an object would lose its order"],
    [{ bash: [{ pattern: "ls*", action: "allow", note: "x" }] }, "must be { pattern, action }"],
    [{ bash: [{ pattern: "ls*", action: "allow" }, { pattern: "ls*", action: "deny" }] }, "is listed twice"],
    [{ bash: [] }, "must contain 1 to 256 patterns"],
    [{ bash: [{ pattern: "", action: "allow" }] }, "printable characters"],
    [{ bash: [{ pattern: "git\nstatus", action: "allow" }] }, "printable characters"],
    [{ bash: [{ pattern: "42", action: "allow" }] }, "must not be only digits"],
    [{ bash: [{ pattern: "*", action: "always" }] }, "must be allow, ask, or deny"],
    [{ bash: Array.from({ length: 257 }, (_, index) => ({ pattern: `cmd${index} *`, action: "allow" })) }, "must contain 1 to 256 patterns"],
  ])("rejects %j", (value, message) => {
    expect(() => parseOpenCodePermissionRules(value)).toThrow(message);
  });

  it("reads the runner environment value strictly", () => {
    expect(parseOpenCodePermissionRulesEnvironment(undefined)).toBeUndefined();
    expect(parseOpenCodePermissionRulesEnvironment(" ")).toBeUndefined();
    expect(parseOpenCodePermissionRulesEnvironment("{}")).toBeUndefined();
    expect(parseOpenCodePermissionRulesEnvironment('{"bash":"ask"}')).toEqual({ bash: "ask" });
    expect(() => parseOpenCodePermissionRulesEnvironment("{bash")).toThrow(`${OPENCODE_PERMISSION_RULES_ENV} is invalid`);
    expect(() => parseOpenCodePermissionRulesEnvironment('{"question":"deny"}')).toThrow("is set by Paperclip Runner");
  });
});
