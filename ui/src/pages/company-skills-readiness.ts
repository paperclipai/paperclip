import type { QueryClient } from "@tanstack/react-query";
import type { CompanySkillDetail, CompanySkillFileDetail } from "@paperclipai/shared";
import { isQueryViewSettled, type QueryViewKind } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";

export type CompanySkillsSurface =
  | { kind: "studio-new" }
  | { kind: "review" }
  | { kind: "discovery" }
  | { kind: "skill-detail"; skillId: string }
  | { kind: "catalog-detail"; catalogRef: string }
  | { kind: "not-found" };

export function resolveCompanySkillsSurface(input: {
  isStudioNew: boolean;
  isDiscovery: boolean;
  isReview?: boolean;
  activeView: "installed" | "catalog";
  selectedSkillId: string | null;
  selectedCatalogRef: string | null;
}): CompanySkillsSurface {
  if (input.isStudioNew) return { kind: "studio-new" };
  if (input.isDiscovery && input.isReview) return { kind: "review" };
  if (input.isDiscovery) return { kind: "discovery" };
  if (input.activeView === "installed" && input.selectedSkillId) {
    return { kind: "skill-detail", skillId: input.selectedSkillId };
  }
  if (input.selectedCatalogRef) {
    return { kind: "catalog-detail", catalogRef: input.selectedCatalogRef };
  }
  return { kind: "not-found" };
}

export function resolveSkillDetailRequestRef(
  queryClient: QueryClient,
  selectedCompanyId: string | null,
  routeSkillToken: string | null,
  resolvedRouteSkillId: string | null,
): { canonicalSkillId: string | null; detailRequestRef: string | null } {
  const tokenCachedDetail = selectedCompanyId && routeSkillToken
    ? queryClient.getQueryData<CompanySkillDetail>(queryKeys.companySkills.detail(selectedCompanyId, routeSkillToken))
    : undefined;
  const canonicalSkillId = resolvedRouteSkillId
    ?? (tokenCachedDetail && typeof tokenCachedDetail.id === "string" ? tokenCachedDetail.id : null);
  const tokenDetailState = selectedCompanyId && routeSkillToken
    ? queryClient.getQueryState(queryKeys.companySkills.detail(selectedCompanyId, routeSkillToken))
    : undefined;
  const canonicalDetailState = selectedCompanyId && canonicalSkillId
    ? queryClient.getQueryState(queryKeys.companySkills.detail(selectedCompanyId, canonicalSkillId))
    : undefined;
  const detailRequestRef = !routeSkillToken
    ? null
    : canonicalSkillId && (canonicalDetailState?.data !== undefined || tokenDetailState?.fetchStatus !== "fetching")
      ? canonicalSkillId
      : routeSkillToken;
  return { canonicalSkillId, detailRequestRef };
}

export function buildSyntheticSkillMarkdownFile(
  matchingDetail: CompanySkillDetail | null,
  selectedPath: string,
): CompanySkillFileDetail | null {
  if (selectedPath !== "SKILL.md" || !matchingDetail || typeof matchingDetail.markdown !== "string") {
    return null;
  }
  const isDiskBackedLocalSkill = Boolean(
    (matchingDetail.sourceType === "local_path" || matchingDetail.sourceType === "catalog")
    && !(
      matchingDetail.currentVersionId
      && (
        matchingDetail.metadata?.skillSourceId
        || matchingDetail.metadata?.sourceKind === "paperclip_bundled"
      )
    ),
  );
  if (isDiskBackedLocalSkill) {
    return null;
  }
  return {
    skillId: matchingDetail.id,
    versionId: matchingDetail.currentVersionId ?? null,
    path: "SKILL.md",
    kind: "skill",
    content: matchingDetail.markdown,
    language: "markdown",
    markdown: true,
    editable: matchingDetail.editable ?? false,
  };
}

export function isCompanySkillsPageContentReady(input: {
  surface: CompanySkillsSurface;
  studioForkFromId: string | null;
  studioForkDetailViewKind: QueryViewKind;
  detailQueryEnabled: boolean;
  detailViewKind: QueryViewKind;
  fileQueryEnabled: boolean;
  hasActiveFile: boolean;
  fileViewKind: QueryViewKind;
  catalogDetailViewKind: QueryViewKind;
  catalogFileQueryEnabled: boolean;
  catalogFileViewKind: QueryViewKind;
  discoveryNeedsCatalog: boolean;
  skillsViewKind: QueryViewKind;
  catalogListViewKind: QueryViewKind;
  mcpSkillsViewKind?: QueryViewKind;
}): boolean {
  switch (input.surface.kind) {
    case "studio-new":
      return !input.studioForkFromId || isQueryViewSettled(input.studioForkDetailViewKind);
    case "review":
      return input.mcpSkillsViewKind !== undefined && isQueryViewSettled(input.mcpSkillsViewKind);
    case "discovery":
      return isQueryViewSettled(input.skillsViewKind)
        && (!input.discoveryNeedsCatalog || isQueryViewSettled(input.catalogListViewKind));
    case "skill-detail":
      return isQueryViewSettled(input.detailViewKind)
        && (!input.fileQueryEnabled || input.hasActiveFile || isQueryViewSettled(input.fileViewKind));
    case "catalog-detail":
      return isQueryViewSettled(input.catalogListViewKind)
        && isQueryViewSettled(input.catalogDetailViewKind)
        && (!input.catalogFileQueryEnabled || isQueryViewSettled(input.catalogFileViewKind));
    case "not-found":
      return isQueryViewSettled(input.skillsViewKind)
        && (!input.detailQueryEnabled || isQueryViewSettled(input.detailViewKind));
  }
}
