import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.pcplace-sandbox-provider";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "PC Place Sandbox Provider",
  description:
    "Sandbox provider plugin that runs Paperclip work on PC Place PCs: always-on Linux VMs with a desktop, paused between runs.",
  author: "PC Place",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "pcplace",
      kind: "sandbox_provider",
      displayName: "PC Place PC",
      description:
        "Creates a PC Place PC through its HTTPS API, runs commands over SSH, and pauses the PC between runs when leases are reused.",
      sandboxCapabilities: { reusableLeases: true },
      configSchema: {
        type: "object",
        properties: {
          // ---- Essentials ----
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Paste your PC Place API token (`pcp_...`, from your first PC's welcome email) or pick a saved Paperclip secret.",
          },
          sshPrivateKey: {
            type: "string",
            format: "secret-ref",
            maxLength: 8192,
            description:
              "Paste an OpenSSH private key, or pick a saved secret. Its public key is put on each new PC. Leave blank to use an on-host key (Advanced → SSH access).",
          },
          size: {
            type: "string",
            enum: ["1gb", "2gb", "4gb", "8gb", "16gb", "32gb"],
            default: "4gb",
            description: "Memory of each PC (1gb to 32gb). 8gb has 2 vCPU and 50 GB disk.",
          },
          reuseLease: {
            type: "boolean",
            description:
              "Pause the PC between runs (memory and disk kept, storage-only billing) and resume it for the next run, instead of deleting it.",
            default: false,
          },
          // ---- Advanced: SSH access ----
          sshIdentityFile: {
            type: "string",
            description:
              "Absolute path to a private key on the Paperclip host. Used only when SSH Private Key is empty; its `.pub` file must sit beside it.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "SSH access",
          },
          strictHostKeyChecking: {
            type: "string",
            description:
              "Host key policy passed to ssh via StrictHostKeyChecking. Typical values are `accept-new`, `yes`, or `no`.",
            default: "accept-new",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "SSH access",
          },
          // ---- Advanced: PC creation ----
          namePrefix: {
            type: "string",
            description: "Prefix for generated PC names.",
            default: "paperclip",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "PC creation",
          },
          setupScript: {
            type: "string",
            description:
              "Shell run once on each new PC as user `pc` (passwordless sudo) before the first command. Defaults to installing Node 24 when it is missing.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "PC creation",
          },
          // ---- Advanced: API + runtime ----
          apiUrl: {
            type: "string",
            description: "PC Place API base URL. Defaults to https://api.pc.place.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "API + runtime",
          },
          timeoutMs: {
            type: "number",
            description: "Timeout for PC lifecycle and SSH operations in milliseconds.",
            default: 300000,
            "x-paperclip-advanced": true,
            "x-paperclip-group": "API + runtime",
          },
          maxOutputBytes: {
            type: "number",
            description:
              "Most bytes kept from each of stdout and stderr of one command (1024 to 8388608). A command that prints more is stopped and its output truncated.",
            default: 8388608,
            "x-paperclip-advanced": true,
            "x-paperclip-group": "API + runtime",
          },
        },
      },
    },
  ],
};

export default manifest;
