import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildVibeCliArgs,
  ensureVibeHomeDir,
  resolveDefaultVibeHome,
  resolveVibeAgentsHome,
  resolveVibeApprovalPolicy,
  resolveVibeExtraArgs,
  resolveVibeHome,
  resolveVibeModel,
  resolveVibeThinking,
  VIBE_THINKING_LEVELS,
} from "./config.js";

describe("resolveVibeThinking", () => {
  it("accepts every documented level including max", () => {
    for (const level of VIBE_THINKING_LEVELS) {
      expect(resolveVibeThinking({ thinking: level })).toBe(level);
    }
    expect(VIBE_THINKING_LEVELS).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
  });

  it("returns null when unset or invalid so the flag is omitted", () => {
    expect(resolveVibeThinking({})).toBeNull();
    expect(resolveVibeThinking({ thinking: "" })).toBeNull();
    expect(resolveVibeThinking({ thinking: "turbo" })).toBeNull();
    expect(resolveVibeThinking({ thinking: 42 })).toBeNull();
  });
});

describe("resolveVibeApprovalPolicy", () => {
  it("defaults to accept-edits, never auto-approve", () => {
    expect(resolveVibeApprovalPolicy({})).toBe("accept-edits");
    expect(resolveVibeApprovalPolicy({ approvalPolicy: "" })).toBe("accept-edits");
    expect(resolveVibeApprovalPolicy({ approvalPolicy: "bogus" })).toBe("accept-edits");
  });

  it("honors an explicit policy", () => {
    expect(resolveVibeApprovalPolicy({ approvalPolicy: "ask" })).toBe("ask");
    expect(resolveVibeApprovalPolicy({ approvalPolicy: "auto-approve" })).toBe("auto-approve");
  });
});

describe("resolveVibeModel", () => {
  it("passes through any generic alias without provider hardcoding", () => {
    expect(resolveVibeModel({ model: "my-local-model" })).toBe("my-local-model");
    expect(resolveVibeModel({ model: "acme/gpt-x" })).toBe("acme/gpt-x");
    expect(resolveVibeModel({ model: "  spaced-alias  " })).toBe("spaced-alias");
  });

  it("returns null when empty so no --model flag is emitted", () => {
    expect(resolveVibeModel({})).toBeNull();
    expect(resolveVibeModel({ model: "   " })).toBeNull();
  });
});

describe("buildVibeCliArgs", () => {
  const base = {
    promptFilePath: "/tmp/run/prompt.md",
    cwd: "/tmp/work",
    outputDir: "/tmp/run",
    model: null,
    thinking: null,
    approvalPolicy: "accept-edits" as const,
    resumeSessionId: null,
    sessionId: null,
    extraArgs: [],
  };

  it("maps thinking max to --thinking max", () => {
    const args = buildVibeCliArgs({ ...base, thinking: "max" });
    const index = args.indexOf("--thinking");
    expect(index).toBeGreaterThan(-1);
    expect(args[index + 1]).toBe("max");
  });

  it("maps a generic model alias to --model <alias>", () => {
    const args = buildVibeCliArgs({ ...base, model: "my-local-model" });
    const index = args.indexOf("--model");
    expect(index).toBeGreaterThan(-1);
    expect(args[index + 1]).toBe("my-local-model");
    expect(args.join(" ")).not.toContain("mistral");
  });

  it("always passes the approval policy and defaults to accept-edits", () => {
    const args = buildVibeCliArgs(base);
    const index = args.indexOf("--approval-policy");
    expect(index).toBeGreaterThan(-1);
    expect(args[index + 1]).toBe("accept-edits");
    expect(args).not.toContain("auto-approve");
  });

  it("uses prompt-file, streaming output, output-dir, workdir and trust", () => {
    const args = buildVibeCliArgs(base);
    expect(args[0]).toBe("-p");
    expect(args[args.indexOf("--prompt-file") + 1]).toBe("/tmp/run/prompt.md");
    expect(args[args.indexOf("--output") + 1]).toBe("streaming");
    expect(args[args.indexOf("--output-dir") + 1]).toBe("/tmp/run");
    expect(args[args.indexOf("--workdir") + 1]).toBe("/tmp/work");
    expect(args).toContain("--trust");
  });

  it("passes --resume when resuming and --session-id for a fresh session", () => {
    const resumeArgs = buildVibeCliArgs({ ...base, resumeSessionId: "saved-id" });
    expect(resumeArgs[resumeArgs.indexOf("--resume") + 1]).toBe("saved-id");
    expect(resumeArgs).not.toContain("--session-id");
    const freshArgs = buildVibeCliArgs({ ...base, sessionId: "fresh-id" });
    expect(freshArgs[freshArgs.indexOf("--session-id") + 1]).toBe("fresh-id");
    expect(freshArgs).not.toContain("--resume");
  });

  it("omits --model and --thinking when unset", () => {
    const args = buildVibeCliArgs(base);
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--thinking");
  });

  it("omits --model and --thinking on resume because Vibe accepts them only for new sessions", () => {
    const args = buildVibeCliArgs({
      ...base,
      resumeSessionId: "saved-id",
      model: "my-local-model",
      thinking: "max",
    });
    expect(args[args.indexOf("--resume") + 1]).toBe("saved-id");
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--thinking");
  });
  it("appends safe extra args and rejects adapter-owned overrides", () => {
    expect(resolveVibeExtraArgs({ extraArgs: ["--max-turns", "4", "--max-price=2"] })).toEqual(["--max-turns", "4", "--max-price=2"]);
    expect(buildVibeCliArgs({ ...base, extraArgs: ["--max-turns", "4"] })).toContain("--max-turns");
    expect(() => resolveVibeExtraArgs({ extraArgs: ["--approval-policy=auto-approve"] })).toThrow(/adapter-owned/);
    expect(() => resolveVibeExtraArgs({ extraArgs: ["--output-dir", "/tmp/other"] })).toThrow(/adapter-owned/);
    expect(() => resolveVibeExtraArgs({ extraArgs: ["--model", "other"] })).toThrow(/adapter-owned/);
  });
});

describe("per-agent VIBE_HOME isolation", () => {
  it("derives a distinct default home per company and agent under the instance root", () => {
    const a = resolveDefaultVibeHome("company-a", "agent-1");
    const b = resolveDefaultVibeHome("company-a", "agent-2");
    const c = resolveDefaultVibeHome("company-b", "agent-1");
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(a).toContain(path.join("companies", "company-a", "vibe", "agents", "agent-1"));
  });

  it("honors the documented vibeHome override", () => {
    expect(resolveVibeHome({ vibeHome: "/tmp/custom-vibe-home" }, "company-a", "agent-1")).toBe(
      path.resolve("/tmp/custom-vibe-home"),
    );
  });

  it("creates the home directory with mode 0700", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-home-test-"));
    const home = path.join(dir, "agent-home");
    try {
      await ensureVibeHomeDir(home);
      const stats = await fs.stat(home);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.mode & 0o777).toBe(0o700);
      const agentsStats = await fs.stat(resolveVibeAgentsHome(home));
      expect(agentsStats.isDirectory()).toBe(true);
      expect(agentsStats.mode & 0o777).toBe(0o700);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
