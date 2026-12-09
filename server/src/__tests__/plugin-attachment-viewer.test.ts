import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";

describe("attachment viewer installation", () => {
  it("accepts the slot and requires the attachment read capability", () => {
    const manifest: PaperclipPluginManifestV1 = {
      id: "example.office-viewer", apiVersion: 1, version: "1.0.0", displayName: "Office viewer", categories: ["ui"],
      description: "Shows office documents", author: "Example",
      capabilities: ["issue.attachments.read"], entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
      ui: { slots: [{ type: "attachmentViewer", id: "docx", displayName: "Word", exportName: "WordViewer", attachmentMatch: { extensions: [".docx"] } }] },
    };
    expect(pluginManifestV1Schema.safeParse(manifest).success).toBe(true);
    const validator = pluginCapabilityValidator();
    expect(validator.validateManifestCapabilities(manifest).allowed).toBe(true);
    expect(validator.validateManifestCapabilities({ ...manifest, capabilities: ["ui.detailTab.register"] })).toMatchObject({ allowed: false, missing: ["issue.attachments.read"] });
  });
});
