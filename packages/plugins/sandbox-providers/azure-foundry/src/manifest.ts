import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const AZURE_FOUNDRY_PLUGIN_ID = "paperclip.azure-foundry-sandbox-provider";
export const AZURE_FOUNDRY_PLUGIN_VERSION = "0.1.0";
export const DEFAULT_AZURE_FOUNDRY_OPERATION_TIMEOUT_MS = 300_000;

const manifest: PaperclipPluginManifestV1 = {
  id: AZURE_FOUNDRY_PLUGIN_ID,
  apiVersion: 1,
  version: AZURE_FOUNDRY_PLUGIN_VERSION,
  displayName: "Microsoft Foundry (Azure) Sandbox Provider",
  description:
    "First-party Paperclip Runner execution environment backed by Microsoft Foundry Hosted Agents (Serverless Managed MicroVMs or customer BYO AKS with KataVmIsolation) over the universal :8088 Invocations protocol.",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "azure-foundry",
      defaultAcquireTimeoutMs: DEFAULT_AZURE_FOUNDRY_OPERATION_TIMEOUT_MS,
      // Standard Paperclip sandbox_provider (`driver: "sandbox"`): Paperclip Core stages
      // and executes `paperclip-runnerd` via `environmentSyncIn` + `environmentExecute`
      // using outbound `dial_wss` (`runnerWebSocketIngress: false`).
      kind: "sandbox_provider",
      displayName: "Azure Foundry (Hosted Agents & BYO AKS)",
      description:
        "Run Paperclip agents on persistent 100 GiB Azure Foundry Computers or isolated per-task Azure Foundry Sandboxes with async Blob durability and optional BYO AKS (KataVmIsolation).",
      supportsReusableLeases: true,
      sandboxCapabilities: {
        incrementalSessionOutput: false,
        concurrentSyncOperations: true,
        duplexCommandStream: false,
        // Azure Foundry Hosted Agents & BYO AKS expose only universal port :8088
        // (/invocations and /invocations_ws), not arbitrary container listener ports.
        // Outbound dial_wss from paperclip-runnerd inside the microVM to Paperclip
        // gives 100% parity across Serverless Foundry and private-VNet BYO AKS.
        runnerWebSocketIngress: false,
      },
      configSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            title: "Runtime Mode",
            enum: ["computer", "sandbox"],
            default: "computer",
            description:
              "Azure Foundry Computer (computer): persistent 100 GiB $HOME per agent (pc-agent-<id>). Azure Foundry Sandbox (sandbox): isolated microVM per run (pc-task-<runId>) for horizontal burst concurrency.",
          },
          connectionId: {
            type: "string",
            title: "Microsoft Foundry Connection ID",
            description:
              "Optional UUID of a linked Microsoft Foundry Connector recorded for lineage. Explicit projectEndpoint and authentication credentials below are required unless pre-populated by the host.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Authentication",
          },
          projectEndpoint: {
            type: "string",
            title: "Foundry Project Endpoint",
            description:
              "Microsoft Foundry Project endpoint (https://<account>.services.ai.azure.com/api/projects/<project>).",
          },
          hostedAgentName: {
            type: "string",
            title: "Hosted Agent Name",
            default: "paperclip-foundry-runner",
            description:
              "Name of the deployed paperclip-foundry-runner Hosted Agent in your Foundry Project (exposing :8088 Invocations).",
          },
          hostedAgentVersion: {
            type: "string",
            title: "Hosted Agent Version",
            description: "Optional pinned Hosted Agent version label.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Foundry Hosted Agent",
          },
          authMode: {
            type: "string",
            title: "Authentication Mode",
            enum: ["entra_service_principal", "api_key", "launcher_token"],
            default: "entra_service_principal",
            description:
              "Entra Service Principal (recommended for Azure Foundry; caches https://ai.azure.com/.default bearer tokens), API key, or direct Launcher Token (for local Docker/BYO-AKS testing).",
          },
          tenantId: {
            type: "string",
            title: "Entra Tenant ID",
            description:
              "Microsoft Entra tenant UUID for client_credentials authentication (required when authMode is entra_service_principal).",
          },
          clientId: {
            type: "string",
            title: "Entra Client ID",
            description:
              "Microsoft Entra application (client) UUID with Azure AI User role on the Foundry Project.",
          },
          clientSecret: {
            type: "string",
            format: "secret-ref",
            title: "Entra Client Secret",
            description:
              "Entra Service Principal client secret. Pasted values are stored as company secrets.",
          },
          entraTokenEndpoint: {
            type: "string",
            title: "Custom Entra Token Endpoint",
            description:
              "Optional OAuth2 v2.0 token endpoint override for official Microsoft Sovereign/Government Entra clouds (login.microsoftonline.com, login.microsoftonline.us, login.chinacloudapi.cn, login.partner.microsoftonline.cn, login.microsoftonline.de).",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Authentication",
          },
          apiKey: {
            type: "string",
            format: "secret-ref",
            title: "Foundry API Key",
            description:
              "Foundry API key when authMode is api_key. Pasted values are stored as company secrets.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Authentication",
          },
          launcherSecret: {
            type: "string",
            format: "secret-ref",
            title: "Launcher Control Secret",
            description:
              "Shared secret sent in the InvocationEnvelope (and HMAC-SHA256 headers) to authenticate :8088 /invocations calls to paperclip-foundry-launcher. Required when authMode is launcher_token and strongly recommended for all deployments.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Authentication",
          },
          aksResourceId: {
            type: "string",
            title: "BYO AKS Cluster Resource ID",
            description:
              "Optional Azure Resource ID (/subscriptions/<subId>/resourceGroups/<rg>/providers/Microsoft.ContainerService/managedClusters/<cluster>) when this Foundry Project is backed by your own AKS cluster (KataVmIsolation). Leave blank for Serverless Foundry Managed MicroVMs.",
          },
          blobSnapshotEnabled: {
            type: "boolean",
            title: "Async Blob Snapshots (>30-day durability)",
            default: true,
            description:
              "When enabled and blobContainerUrl is configured, asynchronously backs up $HOME to Azure Blob Storage out-of-band after turn release (0ms turn latency) so sessions survive Foundry's 30-day inactivity eviction cliff.",
          },
          blobContainerUrl: {
            type: "string",
            title: "Azure Blob Container URL",
            description:
              "Azure Blob container URL (https://<account>.blob.core.windows.net/<container>) for out-of-band $HOME snapshots and cold-boot recovery.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Async Blob Durability",
          },
          blobSasToken: {
            type: "string",
            format: "secret-ref",
            title: "Azure Blob SAS Token",
            description:
              "Optional SAS query string for Blob snapshot PUT/GET access. Pasted values are stored as company secrets.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Async Blob Durability",
          },
          stopSessionOnTurnEnd: {
            type: "boolean",
            title: "Stop Foundry Session Immediately on Release",
            default: false,
            description:
              "Call Foundry's explicit session :stop endpoint on lease release to stop Azure compute billing immediately while retaining $HOME. When false, Azure Foundry manages idle suspension automatically.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Lifecycle & Billing",
          },
          reuseLease: {
            type: "boolean",
            title: "Reuse Lease Across Runs",
            default: true,
            description:
              "Keep the Foundry session affinity across runs (enabled by default for persistent Agent Computers; consumed by Paperclip lease lifecycle and release policy).",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Lifecycle & Billing",
          },
          timeoutMs: {
            type: "number",
            title: "Operation Timeout (ms)",
            default: DEFAULT_AZURE_FOUNDRY_OPERATION_TIMEOUT_MS,
            description: "Default per-operation timeout in milliseconds.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Lifecycle & Billing",
          },
          runnerLifecycleMode: {
            type: "string",
            enum: ["inherit", "per_turn", "warm"],
            default: "inherit",
            description:
              "Host-consumed paperclip_runner lifecycle mode for this environment. Inherit checkpoints and suspends runnerd cleanly between turns so Foundry microVMs can idle-stop or scale to zero safely; warm keeps paperclip-runnerd alive between active turns.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runner",
          },
          runnerIdleTimeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 86400000,
            default: 300000,
            description: "Host-consumed idle timeout for warm paperclip-runnerd processes in milliseconds.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runner",
          },
          allowLoopbackHttpForTest: {
            type: "boolean",
            title: "Allow Loopback HTTP Endpoint (Local/Docker Testing)",
            default: false,
            description:
              "Allow http://127.0.0.1 or http://localhost endpoints for local Docker container verification.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Testing",
          },
        },
      },
    },
  ],
};

export default manifest;
