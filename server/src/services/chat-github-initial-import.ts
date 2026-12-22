export type GitHubInitialImportEndpoint = {
  status: string;
  providerAccountId: string | null;
  setup: {
    github?: {
      stage?: string;
      initialSetupPending?: boolean;
      initialRepositoriesImported?: boolean;
      initialRepositoryImportPending?: boolean;
      repositorySelectionSaved?: boolean;
    };
  };
};

export type GitHubInitialImportResource = {
  id: string;
  enabled: boolean;
  availability: string;
};

export type GitHubInitialImportDecision =
  | { mode: "skip" }
  | { mode: "await_repositories" }
  | {
      mode: "import_and_complete";
      resourceIdsToEnable: string[];
      initializeDefaultConfig: boolean;
    }
  | {
      mode: "complete_without_import";
      initializeDefaultConfig: boolean;
    };

export function isGitHubInitialInstallRequired(
  bot: GitHubInitialImportEndpoint,
): boolean {
  return !bot.providerAccountId || bot.setup.github?.stage === "install";
}

export function isGitHubInitialRepositoryImportPending(
  bot: GitHubInitialImportEndpoint,
): boolean {
  return (
    bot.status !== "active" &&
    bot.setup.github?.initialRepositoryImportPending === true &&
    !bot.setup.github?.repositorySelectionSaved
  );
}

export function planGitHubAdvanceRepositoryRefresh(
  bot: GitHubInitialImportEndpoint,
): "refresh" | "refresh_if_no_enabled_available" | "skip" {
  const needsInitialImport =
    bot.status !== "active" &&
    (!bot.setup.github?.initialRepositoriesImported ||
      isGitHubInitialRepositoryImportPending(bot));
  if (
    isGitHubInitialInstallRequired(bot) ||
    needsInitialImport ||
    bot.setup.github?.initialSetupPending === true
  ) {
    return "refresh";
  }
  return bot.status !== "active" ? "refresh_if_no_enabled_available" : "skip";
}

export function deriveGitHubInitialRepositoryImport(
  bot: GitHubInitialImportEndpoint,
  resources: GitHubInitialImportResource[],
  options: { hasRegistrationSession: boolean },
): GitHubInitialImportDecision {
  const importPending = isGitHubInitialRepositoryImportPending(bot);
  if (bot.setup.github?.initialRepositoriesImported && !importPending) {
    return { mode: "skip" };
  }

  // Fresh manifest and manual Apps import GitHub's initial choices. Saved
  // repository selections and review configuration still belong to the user
  // on recovery, while pre-saved review configuration before App install
  // must not block importing the App installation's repositories.
  const initializeApp =
    options.hasRegistrationSession ||
    bot.setup.github?.initialSetupPending === true ||
    importPending;
  const initializeDefaultConfig = initializeApp && bot.status !== "active";
  const awaitingInitialRepositories =
    initializeApp &&
    importPending &&
    !resources.some((resource) => resource.enabled);

  if (awaitingInitialRepositories) {
    const resourceIdsToEnable = resources
      .filter((resource) => resource.availability === "available")
      .map((resource) => resource.id);
    if (resourceIdsToEnable.length === 0) {
      // Keep initial import pending when GitHub returns zero repositories so
      // granting a repository on GitHub and retrying still imports it cleanly.
      return { mode: "await_repositories" };
    }
    return {
      mode: "import_and_complete",
      resourceIdsToEnable,
      initializeDefaultConfig,
    };
  }

  return {
    mode: "complete_without_import",
    initializeDefaultConfig,
  };
}
