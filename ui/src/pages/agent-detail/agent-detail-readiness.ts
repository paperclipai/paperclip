export function resolveInitialInstructionEntryFile(
  adapterConfig: Record<string, unknown> | null | undefined,
): string {
  const configured = adapterConfig?.instructionsEntryFile;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim();
  }
  const filePath = adapterConfig?.instructionsFilePath;
  if (typeof filePath === "string" && filePath.trim().length > 0) {
    const normalized = filePath.trim().replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const baseName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
    if (baseName.length > 0) return baseName;
  }
  return "AGENTS.md";
}

export function isAgentDetailReadinessGateEnabled(input: {
  routeAgentRef: string;
  activeView: string;
  agentViewKind: string;
  isRedirectingToDefaultTab: boolean;
}): boolean {
  if (!input.routeAgentRef) return false;
  if (input.agentViewKind === "error" || input.isRedirectingToDefaultTab) return true;
  return (
    input.activeView === "overview"
    || input.activeView === "instructions"
    || input.activeView === "skills"
  );
}

export function resolveAgentDetailPageContentReady(input: {
  canFetchAgent: boolean;
  agentViewKind: string;
  agentLoading: boolean;
  hasAgent: boolean;
  isRedirectingToDefaultTab: boolean;
  activeView: string;
  overviewIssuesViewKind: string;
  overviewHeartbeatsViewKind: string;
}): boolean {
  if (!input.canFetchAgent) return false;
  if (input.agentViewKind === "error") return true;
  if (
    input.agentLoading ||
    input.agentViewKind === "reconnecting" ||
    !input.hasAgent ||
    input.isRedirectingToDefaultTab
  ) {
    return false;
  }
  if (input.activeView === "overview") {
    const issuesSettled =
      input.overviewIssuesViewKind !== "loading" &&
      input.overviewIssuesViewKind !== "reconnecting";
    const heartbeatsSettled =
      input.overviewHeartbeatsViewKind !== "loading" &&
      input.overviewHeartbeatsViewKind !== "reconnecting";
    return issuesSettled && heartbeatsSettled;
  }
  return true;
}

export function resolvePromptsTabPageContentReady(input: {
  isLocal: boolean;
  hasBundle: boolean;
  bundleLoading: boolean;
  hasBundleError: boolean;
  selectedFileExists: boolean;
  isDirectMediaFile: boolean;
  hasSelectedFileDetail: boolean;
  fileLoading: boolean;
  hasFileError: boolean;
}): boolean {
  if (!input.isLocal) return true;
  if (input.hasBundleError) return true;
  if (input.bundleLoading && !input.hasBundle) return false;
  if (!input.hasBundle) return false;
  if (!input.selectedFileExists || input.isDirectMediaFile) return true;
  if (input.hasFileError) return true;
  return input.hasSelectedFileDetail || !input.fileLoading;
}

export function resolveSkillsTabPageContentReady(input: {
  hasCompanyId: boolean;
  hasSnapshot: boolean;
  snapshotLoading: boolean;
  hasSnapshotError: boolean;
  hasCompanySkills: boolean;
  companySkillsLoading: boolean;
  hasCompanySkillsError: boolean;
}): boolean {
  if (!input.hasCompanyId) return true;
  const snapshotSettled =
    input.hasSnapshot || input.hasSnapshotError || !input.snapshotLoading;
  const companySkillsSettled =
    input.hasCompanySkills || input.hasCompanySkillsError || !input.companySkillsLoading;
  return snapshotSettled && companySkillsSettled;
}
