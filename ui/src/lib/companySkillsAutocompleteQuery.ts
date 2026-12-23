import { api } from "@/api/client";
import { queryKeys } from "./queryKeys";

export interface CompanySkillAutocompleteItem {
  id: string;
  key: string;
  name: string;
  slug: string;
  description: string | null;
}

export const COMPANY_SKILLS_AUTOCOMPLETE_STALE_TIME_MS = 5 * 60_000;

export function companySkillsAutocompleteQueryOptions(companyId: string | null | undefined) {
  return {
    queryKey: companyId
      ? ([...queryKeys.companySkills.list(companyId), "autocomplete"] as const)
      : (["company-skills", "__none__", "autocomplete"] as const),
    queryFn: () => {
      if (!companyId) {
        throw new Error("companyId required");
      }
      return api.get<CompanySkillAutocompleteItem[]>(
        `/companies/${encodeURIComponent(companyId)}/skills?view=autocomplete`,
      );
    },
    enabled: Boolean(companyId),
    staleTime: COMPANY_SKILLS_AUTOCOMPLETE_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}
