import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.codewire-sandbox-provider";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Codewire Sandbox Provider",
  description:
    "Sandbox provider plugin that runs Paperclip environments on Codewire cloud sandboxes, with suspend/stop and resume for reused leases.",
  author: "Codewire",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "codewire",
      kind: "sandbox_provider",
      displayName: "Codewire Sandbox",
      description:
        "Creates an isolated Codewire cloud sandbox for each run. With reuse on, the sandbox is suspended (standard tier) or stopped after a run and resumed with its workspace for the next run.",
      sandboxCapabilities: { reusableLeases: true },
      configSchema: {
        type: "object",
        properties: {
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Paste a Codewire API key or pick a saved Paperclip secret. Falls back to CODEWIRE_API_KEY on the Paperclip host when omitted.",
          },
          organizationId: {
            type: "string",
            description:
              "Codewire organization ID that owns the sandboxes. Falls back to CODEWIRE_ORGANIZATION_ID or CODEWIRE_ORG_ID on the Paperclip host when omitted.",
          },
          reuseLease: {
            type: "boolean",
            description:
              "Suspend (standard tier) or stop the sandbox after a run and resume it for the next run on the same issue, instead of deleting it.",
            default: false,
          },
          image: {
            type: "string",
            description:
              "Optional container image reference (must supply Node, tar, and any required agent CLIs on PATH). Mutually exclusive with preset and snapshot.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          preset: {
            type: "string",
            description:
              "Optional organization or official Codewire preset slug. Mutually exclusive with image and snapshot.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          snapshot: {
            type: "string",
            description:
              "Optional hosted Codewire snapshot ID to restore for each run. Mutually exclusive with image and preset.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          cpu: {
            type: "number",
            description:
              "Optional vCPU count for the sandbox (for example 2 or 4). Leave blank for the Codewire default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          memoryMb: {
            type: "number",
            description:
              "Optional memory in MiB (for example 4096). Leave blank for the Codewire default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          diskGb: {
            type: "number",
            description:
              "Optional disk size in GiB (for example 20). Leave blank for the Codewire default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          isolationTier: {
            type: "string",
            enum: ["standard", "gvisor", "confidential"],
            description:
              "Optional Codewire isolation tier: standard (VM), gvisor, or confidential.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          networkPolicy: {
            type: "string",
            description:
              "Optional organization network policy name. Leave blank to use the default open policy.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          namePrefix: {
            type: "string",
            description: "Prefix for Codewire sandbox names.",
            default: "paperclip",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          apiUrl: {
            type: "string",
            description:
              "Optional Codewire API URL override (defaults to CODEWIRE_API_URL, CODEWIRE_SERVER_URL, or https://codewire.sh). Must use HTTPS unless pointing to loopback.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runtime",
          },
          workingDirectory: {
            type: "string",
            description:
              "Default workspace directory inside the sandbox. Must be an absolute POSIX path.",
            default: "/workspace",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runtime",
          },
          timeoutMs: {
            type: "number",
            description:
              "Default command timeout in milliseconds. Paperclip also uses it as the default run timeout for this environment.",
            default: 3600000,
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runtime",
          },
        },
      },
    },
  ],
};

export default manifest;
