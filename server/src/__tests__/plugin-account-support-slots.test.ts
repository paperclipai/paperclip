import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";

describe("account and support UI action slots", () => {
  const slotTypes = [
    "companyMembersHeaderAction",
    "sidebarFooterAction",
    "sidebarAccountMenuAction",
    "sidebarAccountMenuHeaderMeta",
    "onboardingStepBanner",
    "trialBlockedBanner",
    "trialGateOverlay",
  ] as const;

  for (const slotType of slotTypes) {
    it(`accepts ${slotType} and requires ui.action.register`, () => {
      const manifest: PaperclipPluginManifestV1 = {
        id: `example.${slotType.toLowerCase()}`,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Example Action",
        categories: ["ui"],
        description: "Optional account/support action",
        author: "Example",
        capabilities: ["ui.action.register"],
        entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
        ui: {
          slots: [
            {
              type: slotType,
              id: "action",
              displayName: "Action",
              exportName: "Action",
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
  }
});
