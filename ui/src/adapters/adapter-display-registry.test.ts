import { describe, expect, it } from "vitest";

import { agentDisplayAdapterType, getAdapterDisplay, getAdapterLabel, getAdapterLabels } from "./adapter-display-registry";

describe("adapter display registry", () => {
  it("shows a pending setup choice without changing the saved execution adapter", () => {
    const agent = { adapterType: "process", adapterConfig: {}, pauseReason: "setup", metadata: {
      setupAdapterPending: true,
      setupAdapterChoice: { adapterType: "paperclip_runner", runnerProvider: "antigravity", runner: "auto" },
    } };
    expect(getAdapterLabel(agentDisplayAdapterType(agent))).toBe("Google Antigravity");
    expect(agent.adapterType).toBe("process");
    expect(agentDisplayAdapterType({ ...agent, pauseReason: "manual" })).toBe("process");
  });
  it("keeps a configured Antigravity runner branded as Google Antigravity", () => {
    const type = agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" } });
    expect(getAdapterLabel(type)).toBe("Google Antigravity");
    const bridgedType = agentDisplayAdapterType({ adapterType: "gemini_local", adapterConfig: { agentCommand: "agy acp", command: "gemini" } });
    expect(getAdapterLabel(bridgedType)).toBe("Google Antigravity");
    const quotedBridgedType = agentDisplayAdapterType({ adapterType: "gemini_local", adapterConfig: { agentCommand: '"/opt/Antigravity CLI/agy" acp', command: "gemini" } });
    expect(getAdapterLabel(quotedBridgedType)).toBe("Google Antigravity");
    const cliOverrideType = agentDisplayAdapterType({ adapterType: "gemini_local", adapterConfig: { engine: "cli", agentCommand: "agy acp", command: "gemini" } });
    expect(getAdapterLabel(cliOverrideType)).toBe("Gemini CLI");
    const acpPrecedenceType = agentDisplayAdapterType({ adapterType: "gemini_local", adapterConfig: { engine: "acp", agentCommand: "gemini --acp", acpAgentCommand: "agy acp" } });
    expect(getAdapterLabel(acpPrecedenceType)).toBe("Gemini CLI");
  });
  it.each([
    ["openai_dot", "OpenAI Dot"],
    ["grok_bot", "Grok Bot"],
    ["muse", "Muse — Personal agent"],
  ])("keeps saved %s external runners branded by provider", (provider, label) => {
    const type = agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider } });
    expect(getAdapterDisplay(type).label).toBe(label);
  });
  it("brands saved Codex runners as Codex without guessing managed or unknown providers", () => {
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } })).toBe("codex_local");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: {} })).toBe("codex_local");
    for (const provider of ["claude_managed", "aws_agentcore", "unknown"]) {
      expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider } })).toBe("paperclip_runner");
    }
  });
  it("uses user-facing labels without the legacy local qualifier for built-in adapters", () => {
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "opencode" } })).toBe("opencode_local");
    expect(getAdapterLabel("codex_local")).toBe("Codex");
    expect(getAdapterLabel("claude_local")).toBe("Claude Code");
    expect(getAdapterLabel("acpx_local")).toBe("ACPX (retired)");
    expect(getAdapterLabel("cursor")).toBe("Cursor");
    expect(getAdapterLabel("gemini_local")).toBe("Gemini CLI");
    expect(getAdapterLabel("grok_local")).toBe("Grok Build");
    expect(getAdapterLabel("kimi_local")).toBe("Kimi Code");
    expect(getAdapterLabel("hermes_local")).toBe("Hermes");
    expect(getAdapterLabel("hermes_gateway")).toBe("Hermes Gateway");
    expect(getAdapterLabel("opencode_local")).toBe("OpenCode");
    expect(getAdapterLabel("pi_local")).toBe("Pi");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "pi" } })).toBe("pi_local");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "copilot" } })).toBe("copilot_runtime");
    expect(getAdapterLabel(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "copilot" } }))).toBe("GitHub Copilot");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "grok" } })).toBe("grok_local");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "kimi" } })).toBe("kimi_local");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "cursor" } })).toBe("cursor");
    expect(agentDisplayAdapterType({ adapterType: "paperclip_runner", adapterConfig: { provider: "cursor_cloud" } })).toBe("cursor_cloud");

    expect(getAdapterLabels()).toMatchObject({
      codex_local: "Codex",
      claude_local: "Claude Code",
      acpx_local: "ACPX (retired)",
      cursor: "Cursor",
      gemini_local: "Gemini CLI",
      grok_local: "Grok Build",
      kimi_local: "Kimi Code",
      hermes_local: "Hermes",
      hermes_gateway: "Hermes Gateway",
      opencode_local: "OpenCode",
      pi_local: "Pi",
    });
  });

  it("drops local suffixes for unknown plugin adapter labels", () => {
    expect(getAdapterLabel("droid_local")).toBe("Droid");
    expect(getAdapterDisplay("droid_local")).toMatchObject({
      label: "Droid",
      description: "External adapter",
    });
  });

  it("keeps a gateway suffix for unknown plugin adapter labels", () => {
    expect(getAdapterLabel("droid_gateway")).toBe("Droid (gateway)");
    expect(getAdapterDisplay("droid_gateway")).toMatchObject({
      label: "Droid (gateway)",
      description: "External gateway adapter",
    });
  });
});
