import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.sandboxplease-sandbox-provider";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "SandboxPlease Sandbox Provider",
  description:
    "Sandbox provider plugin that provisions SandboxPlease sandboxes as Paperclip execution environments.",
  author: "SandboxPlease",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "sandboxplease",
      kind: "sandbox_provider",
      displayName: "SandboxPlease",
      description:
        "Provisions sandboxes through the SandboxPlease API on the provider it routes to, with configurable provider order, size, template, lifetime, and lease reuse.",
      sandboxCapabilities: { reusableLeases: true },
      configSchema: {
        type: "object",
        properties: {
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Environment-specific SandboxPlease API key. Paste a key or an existing Paperclip secret reference; saved environments store pasted values as company secrets. Falls back to SANDBOXPLEASE_API_KEY if omitted.",
          },
          sandbox: {
            type: "string",
            description:
              "auto, a provider such as e2b, or a provider and size such as e2b/standard. Defaults to auto.",
            default: "auto",
          },
          size: {
            type: "string",
            enum: ["small", "standard", "large"],
            description: "Generic sandbox size. Leave empty for the provider default.",
          },
          template: {
            type: "string",
            description:
              "Template or public container image. Leave empty for the SandboxPlease base image.",
          },
          providerOrder: {
            type: "array",
            items: { type: "string" },
            description: "Providers to try first, in this order, such as e2b and daytona.",
          },
          allowFallbacks: {
            type: "boolean",
            description: "Try the next provider when one fails to create the sandbox.",
            default: true,
          },
          timeoutMs: {
            type: "number",
            description:
              "Sandbox lifetime in milliseconds, set when the sandbox is created. Defaults to 1 hour. The maximum is 24 hours.",
            default: 3600000,
          },
          reuseLease: {
            type: "boolean",
            description:
              "Pause and reuse sandboxes across runs. Routes only to providers that can pause.",
            default: false,
          },
        },
      },
    },
  ],
};

export default manifest;
