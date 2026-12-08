import { describe, expect, it } from "vitest";
import {
  OPENCODE_PERMISSION_RULES_ENV,
  parseOpenCodePermissionRules,
  parseOpenCodePermissionRulesEnvironment,
} from "./opencode-permission-rules.js";

describe("OpenCode permission rules", () => {
  it("keeps documented keys, actions and pattern order", () => {
    const rules = parseOpenCodePermissionRules({
      bash: { "*": "ask", "git status *": "allow", "rm *": "deny" },
      edit: "deny",
      webfetch: "allow",
    });
    expect(rules).toEqual({ bash: { "*": "ask", "git status *": "allow", "rm *": "deny" }, edit: "deny", webfetch: "allow" });
    expect(Object.keys(rules.bash as object)).toEqual(["*", "git status *", "rm *"]);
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
    [{ bash: ["allow"] }, "must be allow, ask, or deny"],
    [{ bash: {} }, "must contain 1 to 256 patterns"],
    [{ bash: { "": "allow" } }, "printable characters"],
    [{ bash: { "git\nstatus": "allow" } }, "printable characters"],
    [{ bash: { "42": "allow" } }, "must not be only digits"],
    [{ bash: { "*": "always" } }, "must be allow, ask, or deny"],
    [{ bash: Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`cmd${index} *`, "allow"])) }, "must contain 1 to 256 patterns"],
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
