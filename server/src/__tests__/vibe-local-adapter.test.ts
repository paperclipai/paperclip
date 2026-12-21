import { describe, expect, it } from "vitest";
import { AGENT_ADAPTER_TYPES } from "@paperclipai/shared";
import { BUILTIN_ADAPTER_TYPES } from "../adapters/builtin-adapter-types.js";
import {
  getServerAdapter,
  listServerAdapters,
  requireServerAdapter,
} from "../adapters/registry.js";

describe("vibe_local server registration", () => {
  it("is a builtin adapter type visible in the server registry", () => {
    expect(BUILTIN_ADAPTER_TYPES.has("vibe_local")).toBe(true);
    expect(AGENT_ADAPTER_TYPES).toContain("vibe_local");
    expect(listServerAdapters().some((adapter) => adapter.type === "vibe_local")).toBe(true);
  });

  it("exposes the execute, testEnvironment and session codec contract", () => {
    const adapter = requireServerAdapter("vibe_local");
    expect(adapter.type).toBe("vibe_local");
    expect(typeof adapter.execute).toBe("function");
    expect(typeof adapter.testEnvironment).toBe("function");
    expect(adapter.sessionCodec).toBeDefined();
    expect(adapter.sessionManagement?.supportsSessionResume).toBe(true);
    expect(adapter.models).toEqual([]);
    expect(adapter.supportsInstructionsBundle).toBe(true);
    expect(adapter.instructionsPathKey).toBe("instructionsFilePath");
    expect(adapter.requiresMaterializedRuntimeSkills).toBe(true);
    expect(typeof adapter.listSkills).toBe("function");
    expect(typeof adapter.syncSkills).toBe("function");
    expect(adapter.agentConfigurationDoc).toContain("vibe_local");
    expect(getServerAdapter("vibe_local")).toBe(adapter);
  });

  it("reports side-effect-free environment diagnostics without network calls", async () => {
    const adapter = requireServerAdapter("vibe_local");
    const result = await adapter.testEnvironment({
      companyId: "company-1",
      adapterType: "vibe_local",
      config: { cwd: process.cwd(), command: process.execPath },
    });
    expect(result.adapterType).toBe("vibe_local");
    expect(result.status).toBe("pass");
    const codes = result.checks.map((check) => check.code);
    expect(codes).toContain("vibe_cwd_valid");
    expect(codes).toContain("vibe_command_resolvable");
    expect(codes).toContain("vibe_home_isolated");
    expect(codes).toContain("vibe_approval_policy");
    const approval = result.checks.find((check) => check.code === "vibe_approval_policy");
    expect(approval?.message).toContain("accept-edits");
  });
});
