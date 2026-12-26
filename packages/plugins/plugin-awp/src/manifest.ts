import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "paperclipai.plugin-awp",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "AWP Workflows",
  description: "Import an Agentic Workflow Protocol (AWP) manifest as a task tree, and export a task tree as an AWP manifest.",
  author: "Agentic Workflow Protocol",
  categories: ["automation", "ui"],
  capabilities: [
    "issues.read",
    "issues.create",
    "issue.relations.read",
    "issue.documents.read",
    "issue.documents.write",
    "agents.read",
    "authorization.policies.read",
    "ui.page.register",
    "ui.detailTab.register"
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui"
  },
  ui: {
    slots: [
      {
        type: "page",
        id: "awp-page",
        displayName: "AWP Workflows",
        exportName: "AwpPage",
        routePath: "awp"
      },
      {
        type: "taskDetailView",
        id: "awp-issue-panel",
        displayName: "AWP",
        exportName: "AwpIssuePanel",
        entityTypes: ["issue"]
      }
    ]
  }
};

export default manifest;
