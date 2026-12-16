import { expect, it } from "vitest";
import { cloudRegistrationIdentityDigest } from "../services/cloud-configuration-evidence.js";

const installed = { pluginKey: "paperclip.sandbox", packageName: "@paperclipai/plugin-sandbox", version: "1.2.0", manifestJson: { id: "paperclip.sandbox", version: "1.2.0" }, status: "installed" };

it("ignores plugin activation status changes made while the image is inspected", () => {
  // Startup activation flips installed -> ready (or ready -> error) concurrently with qualification.
  const before = [installed];
  const afterActivation = [{ ...installed, status: "ready" }];
  const afterTimeout = [{ ...installed, status: "error" }];
  expect(cloudRegistrationIdentityDigest(afterActivation)).toBe(cloudRegistrationIdentityDigest(before));
  expect(cloudRegistrationIdentityDigest(afterTimeout)).toBe(cloudRegistrationIdentityDigest(before));
});

it("still detects package identity and registration set changes", () => {
  const before = cloudRegistrationIdentityDigest([installed]);
  expect(cloudRegistrationIdentityDigest([{ ...installed, version: "1.3.0" }])).not.toBe(before);
  expect(cloudRegistrationIdentityDigest([{ ...installed, manifestJson: { id: "paperclip.sandbox", version: "1.2.0", description: "new" } }])).not.toBe(before);
  expect(cloudRegistrationIdentityDigest([])).not.toBe(before);
});
