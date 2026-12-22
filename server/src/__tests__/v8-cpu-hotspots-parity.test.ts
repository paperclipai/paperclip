import { afterEach, describe, expect, it, vi } from "vitest";
import {
  looksLikeCredentialJwt,
  redactCommandText,
} from "@paperclipai/adapter-utils/command-redaction";
import { redactSensitiveText } from "../redaction.js";
import { secretService } from "../services/secrets.js";
import { createWorkScheduler } from "../services/work-scheduler.js";
import {
  projectSafeChatPublication,
  projectSafeChatPublicationText,
} from "../services/chat-publication-projection.js";
import { readProjectWorkspaceRuntimeConfig } from "../services/project-workspace-runtime-config.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("v8 CPU hotspot parity and regression guards", () => {
  it("preserves exact redaction behavior for single-dot prose, dotted identifiers, JWTs, and secret fields", () => {
    expect(redactSensitiveText("Updated server/src/index.ts in 0.42s.")).toBe(
      "Updated server/src/index.ts in 0.42s.",
    );
    expect(redactCommandText("git diff server/src/index.ts")).toBe(
      "git diff server/src/index.ts",
    );
    expect(redactCommandText("paperclip.capability.tool-result.v1")).toBe(
      "paperclip.capability.tool-result.v1",
    );

    const standardJwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(looksLikeCredentialJwt(standardJwt)).toBe(true);
    expect(redactCommandText(`token ${standardJwt}`)).toBe("token ***REDACTED***");

    const whitespaceHeader = Buffer.from(' {"alg":"HS256"}', "utf8").toString("base64url");
    const payload = Buffer.from('{"sub":"1234567890"}', "utf8").toString("base64url");
    const paddedJwt = `${whitespaceHeader}.${payload}.sig_1234567890`;
    expect(looksLikeCredentialJwt(paddedJwt)).toBe(true);
    expect(redactCommandText(`value ${paddedJwt}`)).toBe("value ***REDACTED***");

    expect(
      redactSensitiveText('{"login_url":"https://example.com/auth/callback"}'),
    ).toBe('{"login_url":"***REDACTED***"}');
    expect(
      redactSensitiveText("Authorization: Bearer super-secret-value-123"),
    ).toBe("Authorization: ***REDACTED***");
    expect(
      redactCommandText("curl --api-key mysecret123 https://example.com"),
    ).toBe("curl --api-key ***REDACTED*** https://example.com");
    expect(
      redactCommandText("OPENAI_API_KEY=sk-1234567890abcdef echo ok"),
    ).toBe("OPENAI_API_KEY=***REDACTED*** echo ok");
    expect(
      redactCommandText("ghp_1234567890abcdef1234567890abcdef"),
    ).toBe("***REDACTED***");
    expect(
      redactCommandText("AKIA1234567890ABCDEF"),
    ).toBe("***REDACTED***");
  });

  it("caches secretService instances per db object while isolating distinct db/tx handles", () => {
    const dbA = {} as never;
    const dbB = {} as never;
    const first = secretService(dbA);
    const second = secretService(dbA);
    const third = secretService(dbB);
    expect(first).toBe(second);
    expect(first).not.toBe(third);
  });

  it("truncates chat publication card titles by Unicode code points without splitting surrogate pairs", () => {
    const emoji = "🚀";
    const overLimit = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Done.",
      interaction: {
        id: "interaction_1",
        card: {
          kind: "confirmation",
          title: emoji.repeat(200),
        },
      },
    });
    expect(Array.from(overLimit.card!.title).length).toBe(160);
    expect(overLimit.card!.title.endsWith(emoji)).toBe(true);

    const exact = emoji.repeat(160);
    const exactLimit = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Done.",
      interaction: {
        id: "interaction_2",
        card: {
          kind: "confirmation",
          title: exact,
        },
      },
    });
    expect(exactLimit.card!.title).toBe(exact);
    expect(projectSafeChatPublicationText("Hello 🚀")).toBe("Hello 🚀");
  });

  it("maintains exact work-scheduler ordering, cancellation, and avoids redundant timer re-arming", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const scheduler = createWorkScheduler();
    const order: string[] = [];

    scheduler.schedule("earliest", 100, () => order.push("earliest"));
    const callsAfterFirst = setTimeoutSpy.mock.calls.length;

    for (let i = 0; i < 200; i += 1) {
      scheduler.schedule(`later-${i}`, 500 + i, () => order.push(`later-${i}`));
    }
    expect(setTimeoutSpy.mock.calls.length).toBe(callsAfterFirst);
    expect(scheduler.nextWakeAt()).toBe(100);

    scheduler.cancel("missing-key");
    scheduler.cancel("later-50");
    expect(setTimeoutSpy.mock.calls.length).toBe(callsAfterFirst);

    scheduler.schedule("tie-a", 100, () => {
      order.push("tie-a");
      scheduler.cancel("tie-b");
    });
    scheduler.schedule("tie-b", 100, () => order.push("tie-b"));
    scheduler.schedule("tie-c", 100, () => order.push("tie-c"));

    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(["earliest", "tie-a", "tie-c"]);
    expect(scheduler.nextWakeAt()).toBe(500);

    scheduler.stop();
    setTimeoutSpy.mockRestore();
  });

  it("clones project workspace runtime config safely including own __proto__ keys", () => {
    const rawRuntime = JSON.parse('{"command":"pnpm dev","__proto__":{"polluted":true}}');
    const metadata = {
      runtimeConfig: {
        workspaceRuntime: rawRuntime,
        desiredState: "running",
        serviceStates: { web: "running", ignored: "unknown", api: "stopped" },
      },
    };
    const parsed = readProjectWorkspaceRuntimeConfig(metadata);
    expect(parsed).not.toBeNull();
    expect(parsed!.workspaceRuntime).not.toBe(rawRuntime);
    expect(parsed!.workspaceRuntime!.command).toBe("pnpm dev");
    expect(Object.getPrototypeOf(parsed!.workspaceRuntime)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(parsed!.workspaceRuntime, "__proto__")).toBe(true);
    expect(parsed!.desiredState).toBe("running");
    expect(parsed!.serviceStates).toEqual({ web: "running", api: "stopped" });
  });
});
