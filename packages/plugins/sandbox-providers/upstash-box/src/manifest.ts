import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.upstash-box-sandbox-provider";
const PLUGIN_VERSION = "0.2.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Upstash Box Sandbox Provider",
  description:
    "Sandbox provider plugin that runs Paperclip environments on Upstash Box, with pause and resume for reused leases.",
  author: "Upstash",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "upstash-box",
      kind: "sandbox_provider",
      displayName: "Upstash Box",
      description:
        "Creates an isolated Upstash Box for each run. With reuse on, the box is paused after a run and resumed for the next run on the same issue. Files are kept across a pause; running processes are not.",
      sandboxCapabilities: {
        reusableLeases: true,
        incrementalSessionOutput: true,
        duplexCommandStream: true,
        concurrentSyncOperations: true,
        runnerWebSocketIngress: true,
      },
      // Hosts the Claude setup-token login on a live terminal in an ephemeral box.
      supportsLoginPty: true,
      // A setup box the user configures over SSH, captured as a Box snapshot.
      supportsInteractiveSetup: true,
      interactiveSetupConnectionTypes: ["ssh"],
      supportsTemplateCapture: true,
      templateRefKind: "snapshot",
      templateConfigBinding: { field: "snapshot", unsetFields: [] },
      // Snapshots belong to the Upstash account of the API key.
      templateIdentityPaths: ["apiKey"],
      supportsTemplateDelete: true,
      configSchema: {
        type: "object",
        properties: {
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Paste an Upstash Box API key or pick a saved Paperclip secret. Create one in the Upstash Console under Box.",
          },
          reuseLease: {
            type: "boolean",
            description:
              "Pause the box after a run and resume it for the next run on the same issue, instead of deleting it. Files are kept; running processes are not. On by default: waking a paused box is much faster than creating one. A paused box bills storage only.",
            default: true,
          },
          snapshot: {
            type: "string",
            description:
              "Optional snapshot ID to start each run from, for example a box with your tools preinstalled. Leave blank to start from the default image (Node, git, Claude Code, Codex and OpenCode preinstalled).",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Box",
          },
          size: {
            type: "string",
            enum: ["small", "medium", "large"],
            description: "Box size: small (2 vCPU / 4 GB), medium (4 / 8) or large (8 / 16).",
            default: "small",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Box",
          },
          namePrefix: {
            type: "string",
            description: "Prefix for box names.",
            default: "paperclip",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Box",
          },
          timeoutMs: {
            type: "number",
            description:
              "Default command deadline in milliseconds when a run sets none. Paperclip also uses it as the default run timeout for this environment.",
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
