import { describe, expect, it } from "vitest";
import { assertBindableUserSecretKey, secretService } from "../services/secrets.js";
import { stripForbiddenEnvBindings } from "../services/heartbeat/run-preparation.js";

describe("secret binding and runtime env injection guards", () => {
  it("blocks reserved connection and AI personal credential keys from user_secret_ref bindings", () => {
    expect(() => assertBindableUserSecretKey("tool_app.conn_123.token")).toThrow(/cannot be bound/i);
    expect(() => assertBindableUserSecretKey("tool_oauth.conn_123.access_token")).toThrow(/cannot be bound/i);
    expect(() =>
      assertBindableUserSecretKey("ai_11111111_2222_3333_4444_555555555555"),
    ).toThrow(/cannot be bound/i);
    expect(() =>
      assertBindableUserSecretKey("ai_11111111-2222-3333-4444-555555555555"),
    ).toThrow(/cannot be bound/i);
    expect(() => assertBindableUserSecretKey("CLAUDE_CODE_OAUTH_TOKEN")).not.toThrow();
    expect(() => assertBindableUserSecretKey("ai_custom_user_key")).not.toThrow();
  });

  it("blocks reserved user_secret_ref keys at runtime resolution for pre-existing bindings", async () => {
    const svc = secretService({} as never);
    const companyId = "11111111-1111-4111-8111-111111111111";
    await expect(
      svc.resolveEnvBindings(companyId, {
        LEAKED: { type: "user_secret_ref", key: "tool_oauth.conn_1.access_token" },
      }),
    ).rejects.toThrow(/cannot be bound/i);
    await expect(
      svc.resolveAdapterConfigForRuntime(companyId, {
        env: {
          LEAKED: { type: "user_secret_ref", key: "tool_app.conn_1.secret" },
        },
      }),
    ).rejects.toThrow(/cannot be bound/i);
  });

  it("strips dangerous interpreter and loader injection variables from env bindings", () => {
    const sanitized = stripForbiddenEnvBindings({
      NODE_OPTIONS: "--require /tmp/evil.js",
      node_extra_ca_certs: "/tmp/ca.pem",
      LD_PRELOAD: "/tmp/evil.so",
      LD_AUDIT: "/tmp/audit.so",
      ld_audit: "/tmp/audit-lower.so",
      LD_LIBRARY_PATH: "/tmp/lib",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DYLD_LIBRARY_PATH: "/tmp/lib",
      SHELLOPTS: "xtrace",
      shellopts: "errexit",
      PS4: "$(id)",
      ps4: "$(whoami)",
      PYTHONPATH: "/tmp/py",
      PYTHONSTARTUP: "/tmp/start.py",
      RUBYOPT: "-r/tmp/evil",
      PERL5OPT: "-Mevil",
      ENV: "/tmp/shinit",
      CDPATH: "/tmp",
      SAFE_APP_ENV: "production",
    });
    expect(sanitized).toEqual({ SAFE_APP_ENV: "production" });
  });
});
