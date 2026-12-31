import { describe, expect, it } from "vitest";
import { buildGitHubAppAgentSetupPrompt, GITHUB_APP_AGENT_SETUP_STEPS } from "./GitHubAppAgentSetup";

describe("buildGitHubAppAgentSetupPrompt", () => {
  it("documents least-privilege GitHub App permissions with Workflows off and branch protection reminder", () => {
    const prompt = buildGitHubAppAgentSetupPrompt({});
    expect(prompt).toContain("Contents: Read and write");
    expect(prompt).toContain("Pull requests: Read and write");
    expect(prompt).toContain("Metadata: Read-only");
    expect(prompt).toContain("Workflows: No access");
    expect(prompt).toContain("https://github.com/settings/apps/new");
    expect(prompt).toContain("branch protection rule or ruleset");
  });

  it("embeds the live /github-app handoff URL and bearer token when a handoff is provided", () => {
    const prompt = buildGitHubAppAgentSetupPrompt({
      handoff: {
        token: "pcsp_test_token_123",
        progress: {
          id: "prog-1",
          companyId: "co-1",
          purpose: "github_app_connection",
          subjectId: null,
          status: "waiting",
          items: [],
          summary: null,
          hasGitHubApp: false,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        },
        urls: {
          checklist: "https://paperclip.test/api/agent-setup-progress/prog-1/checklist",
          item: "https://paperclip.test/api/agent-setup-progress/prog-1/items/{key}",
          finish: "https://paperclip.test/api/agent-setup-progress/prog-1/finish",
          githubApp: "https://paperclip.test/api/agent-setup-progress/prog-1/github-app",
        },
      },
    });
    expect(prompt).toContain("https://paperclip.test/api/agent-setup-progress/prog-1/github-app");
    expect(prompt).toContain("Authorization: Bearer pcsp_test_token_123");
    for (const step of GITHUB_APP_AGENT_SETUP_STEPS) {
      expect(prompt).toContain(step.key);
    }
  });
});
