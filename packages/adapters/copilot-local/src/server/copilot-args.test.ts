import { describe, expect, it } from "vitest";
import {
  buildCopilotArgs,
  filterCopilotExtraArgs,
  readCopilotAllowAll,
  readCopilotExtraArgs,
} from "./copilot-args.js";

const base = {
  model: "",
  effort: "",
  resumeSessionId: null,
  usageOutputFile: "/tmp/usage.json",
  addDirs: [],
  extraArgs: [],
  allowAll: true,
} as const;

describe("filterCopilotExtraArgs", () => {
  it("passes ordinary flags through untouched", () => {
    const extra = ["--deny-tool", "shell(rm)", "--add-dir=/data", "--experimental"];

    expect(filterCopilotExtraArgs(extra)).toEqual({ args: extra, dropped: [] });
  });

  it("drops adapter-owned flags in separate and --flag=value forms", () => {
    const filtered = filterCopilotExtraArgs([
      "--output-format",
      "text",
      "--resume=abc",
      "-p",
      "do something",
      "--usage-output-file",
      "/x",
      "--keep",
    ]);

    expect(filtered.args).toEqual(["--keep"]);
    expect(filtered.dropped).toEqual(["--output-format", "--resume", "-p", "--usage-output-file"]);
  });

  it("drops owned boolean flags without swallowing the next argument", () => {
    const filtered = filterCopilotExtraArgs(["--continue", "--keep", "--acp"]);

    expect(filtered.args).toEqual(["--keep"]);
    expect(filtered.dropped).toEqual(["--continue", "--acp"]);
  });

  it("does not swallow a following flag when an optional-value flag has no value", () => {
    const filtered = filterCopilotExtraArgs(["--resume", "--keep", "-r", "id-1", "-i"]);

    expect(filtered.args).toEqual(["--keep"]);
    expect(filtered.dropped).toEqual(["--resume", "-r", "-i"]);
  });

  it("drops attached short forms of owned flags without swallowing the next argument", () => {
    const filtered = filterCopilotExtraArgs(["-pdo-it", "--keep", "-rabc"]);

    expect(filtered.args).toEqual(["--keep"]);
    expect(filtered.dropped).toEqual(["-p", "-r"]);
  });

  it("keeps attached short forms of flags the adapter does not own", () => {
    const extra = ["-n5", "--keep"];

    expect(filterCopilotExtraArgs(extra)).toEqual({ args: extra, dropped: [] });
  });
});

describe("readCopilotExtraArgs", () => {
  it("reads extraArgs, falling back to the legacy args key, and filters owned flags", () => {
    expect(readCopilotExtraArgs({ extraArgs: ["--keep", "--resume", "x"], args: ["--legacy"] })).toEqual({
      args: ["--keep"],
      dropped: ["--resume"],
    });
    expect(readCopilotExtraArgs({ args: ["--legacy"] })).toEqual({ args: ["--legacy"], dropped: [] });
    expect(readCopilotExtraArgs({})).toEqual({ args: [], dropped: [] });
  });
});

describe("readCopilotAllowAll", () => {
  it("skips permissions unless the config explicitly turns it off", () => {
    expect(readCopilotAllowAll({})).toBe(true);
    expect(readCopilotAllowAll({ dangerouslySkipPermissions: true })).toBe(true);
    expect(readCopilotAllowAll({ dangerouslySkipPermissions: false })).toBe(false);
    expect(readCopilotAllowAll({ dangerouslySkipPermissions: "false" })).toBe(true);
  });
});

describe("buildCopilotArgs", () => {
  it("builds the headless baseline without a prompt argument", () => {
    expect(buildCopilotArgs(base)).toEqual([
      "--output-format",
      "json",
      "--stream",
      "off",
      "--allow-all",
      "--no-ask-user",
      "--usage-output-file",
      "/tmp/usage.json",
    ]);
  });

  it("leaves --allow-all out but stays non-interactive when permissions are not skipped", () => {
    expect(buildCopilotArgs({ ...base, allowAll: false })).toEqual([
      "--output-format",
      "json",
      "--stream",
      "off",
      "--no-ask-user",
      "--usage-output-file",
      "/tmp/usage.json",
    ]);
  });

  it("omits the usage report for probes that have none", () => {
    expect(buildCopilotArgs({ ...base, usageOutputFile: null })).not.toContain("--usage-output-file");
  });

  it("adds model, effort, resume and extra directories", () => {
    const args = buildCopilotArgs({
      ...base,
      model: " claude-sonnet-5.5 ",
      effort: "HIGH",
      resumeSessionId: "sess-1",
      addDirs: ["/agent/instructions/"],
      extraArgs: ["--deny-tool", "shell(rm)"],
    });

    expect(args).toEqual([
      "--output-format",
      "json",
      "--stream",
      "off",
      "--allow-all",
      "--no-ask-user",
      "--model",
      "claude-sonnet-5.5",
      "--reasoning-effort",
      "high",
      "--resume",
      "sess-1",
      "--add-dir",
      "/agent/instructions/",
      "--usage-output-file",
      "/tmp/usage.json",
      "--deny-tool",
      "shell(rm)",
    ]);
  });

  it("forwards auto as a model", () => {
    expect(buildCopilotArgs({ ...base, model: "auto" })).toContain("auto");
  });

  it("ignores an effort the CLI would reject", () => {
    expect(buildCopilotArgs({ ...base, effort: "turbo" })).not.toContain("--reasoning-effort");
  });

  it("lets an explicit --model or --reasoning-effort in extraArgs win", () => {
    const args = buildCopilotArgs({
      ...base,
      model: "auto",
      effort: "low",
      extraArgs: ["--model=gpt-6-sol", "--reasoning-effort", "max"],
    });

    expect(args.filter((arg) => arg === "--model")).toHaveLength(0);
    expect(args).toContain("--model=gpt-6-sol");
    expect(args.filter((arg) => arg === "--reasoning-effort")).toHaveLength(1);
    expect(args).not.toContain("auto");
    expect(args).not.toContain("low");
  });
});
