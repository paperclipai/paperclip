import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";

describe("chatSetupMethod UI slot", () => {
  it("accepts chatSetupMethod in manifest schema and requires ui.action.register", () => {
    const manifest: PaperclipPluginManifestV1 = {
      id: "example.chat-setup",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Example Chat Setup",
      categories: ["ui"],
      description: "Optional chat channel setup method",
      author: "Example",
      capabilities: ["ui.action.register"],
      entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
      ui: {
        slots: [
          {
            type: "chatSetupMethod",
            id: "managed-slack-setup",
            displayName: "Managed Slack Setup",
            exportName: "ManagedSlackSetup",
          },
        ],
      },
    };

    pluginManifestV1Schema.parse(manifest);
    const validator = pluginCapabilityValidator();
    expect(validator.validateManifestCapabilities(manifest).allowed).toBe(true);
    expect(
      validator.validateManifestCapabilities({ ...manifest, capabilities: [] }),
    ).toMatchObject({
      allowed: false,
      missing: ["ui.action.register"],
    });
  });
});
