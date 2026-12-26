import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const description = "Use iFlytek Spark-X2.6 and Spark-X2.6-4B with local OpenCode and Hermes.";

export default {
  id: "paperclip.sparkmaas",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "SparkMaaS",
  description,
  author: "bltang66",
  categories: ["connector"],
  capabilities: ["ai.providers.provide", "secrets.read-ref", "http.outbound"],
  entrypoints: { worker: "./dist/worker.js" },
  aiProvider: {
    name: "SparkMaaS",
    description,
    logoUrl: "/brands/apps/sparkmaas.svg",
    protocol: "chat",
    harnesses: ["opencode_local", "hermes_local"],
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      apiKey: {
        title: "Spark MaaS API key",
        type: "string",
        format: "secret-ref",
        description: "Select the company secret containing your iFlytek MaaS API key.",
      },
    },
    required: ["apiKey"],
  },
} satisfies PaperclipPluginManifestV1;
