import type { QueryClient } from "@tanstack/react-query";
import type { CompanySkillDetail, CompanySkillFileDetail } from "@paperclipai/shared";
import type { QueryViewKind } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";

export function isQueryViewSettled(kind: QueryViewKind): boolean {
  return kind !== "loading" && kind !== "reconnecting";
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
  isStudioNew: boolean;
  studioForkFromId: string | null;
  studioForkDetailViewKind: QueryViewKind;
  selectedCatalogRef: string | null;
  catalogDetailViewKind: QueryViewKind;
  routeSkillToken: string | null;
  detailViewKind: QueryViewKind;
  discoveryNeedsCatalog: boolean;
  skillsViewKind: QueryViewKind;
  catalogListViewKind: QueryViewKind;
}): boolean {
  if (input.isStudioNew) {
    return !input.studioForkFromId || isQueryViewSettled(input.studioForkDetailViewKind);
  }
  if (input.selectedCatalogRef) {
    return isQueryViewSettled(input.catalogDetailViewKind);
  }
  if (input.routeSkillToken) {
    return isQueryViewSettled(input.detailViewKind);
  }
  return isQueryViewSettled(input.skillsViewKind)
    && (!input.discoveryNeedsCatalog || isQueryViewSettled(input.catalogListViewKind));
}
