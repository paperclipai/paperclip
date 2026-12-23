import { describe, expect, it } from "vitest";
import {
  deriveGitHubInitialRepositoryImport,
  isGitHubInitialInstallRequired,
  isGitHubInitialRepositoryImportPending,
  planGitHubAdvanceRepositoryRefresh,
  type GitHubInitialImportEndpoint,
} from "./chat-github-initial-import.js";

function makeBot(
  overrides: Partial<GitHubInitialImportEndpoint> = {},
): GitHubInitialImportEndpoint {
  return {
    status: "attention",
    providerAccountId: "acct-1",
    setup: {
      github: {
        stage: "repositories",
        initialSetupPending: true,
        initialRepositoriesImported: false,
        initialRepositoryImportPending: true,
        repositorySelectionSaved: false,
      },
    },
    ...overrides,
  };
}

describe("chat-github-initial-import", () => {
  it("requires initial install when providerAccountId is missing or stage is install", () => {
    expect(isGitHubInitialInstallRequired(makeBot({ providerAccountId: null }))).toBe(true);
    expect(
      isGitHubInitialInstallRequired(makeBot({ setup: { github: { stage: "install" } } })),
    ).toBe(true);
    expect(isGitHubInitialInstallRequired(makeBot())).toBe(false);
  });

  it("plans repository refresh based on install/import state and active status", () => {
    expect(planGitHubAdvanceRepositoryRefresh(makeBot())).toBe("refresh");
    expect(
      planGitHubAdvanceRepositoryRefresh(
        makeBot({
          status: "verifying",
          setup: {
            github: {
              stage: "repositories",
              initialSetupPending: false,
              initialRepositoriesImported: true,
              initialRepositoryImportPending: false,
              repositorySelectionSaved: true,
            },
          },
        }),
      ),
    ).toBe("refresh_if_no_enabled_available");
    expect(
      planGitHubAdvanceRepositoryRefresh(
        makeBot({
          status: "active",
          setup: {
            github: {
              stage: "repositories",
              initialSetupPending: false,
              initialRepositoriesImported: true,
              initialRepositoryImportPending: false,
              repositorySelectionSaved: true,
            },
          },
        }),
      ),
    ).toBe("skip");
  });

  it("imports all available repositories on fresh install even without a registration session", () => {
    const decision = deriveGitHubInitialRepositoryImport(
      makeBot(),
      [
        { id: "r1", enabled: false, availability: "available" },
        { id: "r2", enabled: false, availability: "removed" },
        { id: "r3", enabled: false, availability: "available" },
      ],
      { hasRegistrationSession: false },
    );
    expect(decision).toEqual({
      mode: "import_and_complete",
      resourceIdsToEnable: ["r1", "r3"],
      initializeDefaultConfig: true,
    });
  });

  it("keeps initial import open when GitHub returns zero available repositories", () => {
    expect(
      deriveGitHubInitialRepositoryImport(makeBot(), [], { hasRegistrationSession: true }),
    ).toEqual({ mode: "await_repositories" });
    expect(
      deriveGitHubInitialRepositoryImport(
        makeBot(),
        [{ id: "r1", enabled: false, availability: "removed" }],
        { hasRegistrationSession: true },
      ),
    ).toEqual({ mode: "await_repositories" });
  });

  it("recovers verifying endpoints stuck with initialRepositoriesImported=true and pending import", () => {
    const stuckBot = makeBot({
      status: "verifying",
      setup: {
        github: {
          stage: "repositories",
          initialSetupPending: false,
          initialRepositoriesImported: true,
          initialRepositoryImportPending: true,
          repositorySelectionSaved: false,
        },
      },
    });
    expect(isGitHubInitialRepositoryImportPending(stuckBot)).toBe(true);
    expect(
      deriveGitHubInitialRepositoryImport(
        stuckBot,
        [{ id: "r1", enabled: false, availability: "available" }],
        { hasRegistrationSession: false },
      ),
    ).toEqual({
      mode: "import_and_complete",
      resourceIdsToEnable: ["r1"],
      initializeDefaultConfig: true,
    });
  });

  it("skips import when the user already saved an explicit repository selection (even all disabled)", () => {
    const bot = makeBot({
      status: "verifying",
      setup: {
        github: {
          stage: "repositories",
          initialSetupPending: false,
          initialRepositoriesImported: true,
          initialRepositoryImportPending: false,
          repositorySelectionSaved: true,
        },
      },
    });
    expect(isGitHubInitialRepositoryImportPending(bot)).toBe(false);
    expect(
      deriveGitHubInitialRepositoryImport(
        bot,
        [{ id: "r1", enabled: false, availability: "available" }],
        { hasRegistrationSession: false },
      ),
    ).toEqual({ mode: "skip" });
  });

  it("completes without auto-enabling repositories for legacy drafts without initialRepositoryImportPending", () => {
    const legacyBot = makeBot({
      status: "attention",
      setup: {
        github: {
          stage: "repositories",
          initialSetupPending: false,
          initialRepositoriesImported: false,
          repositorySelectionSaved: false,
        },
      },
    });
    expect(
      deriveGitHubInitialRepositoryImport(
        legacyBot,
        [{ id: "r1", enabled: false, availability: "available" }],
        { hasRegistrationSession: false },
      ),
    ).toEqual({
      mode: "complete_without_import",
      initializeDefaultConfig: false,
    });
  });

  it("never initializes default config for already-active bots", () => {
    const activeBot = makeBot({
      status: "active",
      setup: {
        github: {
          stage: "repositories",
          initialSetupPending: true,
          initialRepositoriesImported: false,
          initialRepositoryImportPending: true,
          repositorySelectionSaved: false,
        },
      },
    });
    expect(
      deriveGitHubInitialRepositoryImport(
        activeBot,
        [{ id: "r1", enabled: false, availability: "available" }],
        { hasRegistrationSession: true },
      ),
    ).toEqual({
      mode: "complete_without_import",
      initializeDefaultConfig: false,
    });
  });
});
