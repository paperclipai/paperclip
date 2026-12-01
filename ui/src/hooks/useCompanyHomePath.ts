import { HOME_PATH, resolveCompanyHomePath, type CompanyHomePath } from "@/lib/company-home";
import { useResponsibilitiesEnabled } from "./useResponsibilitiesEnabled";

/**
 * The company-relative home path, always `/home`.
 *
 * `loaded` still waits for instance settings so redirects keep their old
 * timing; Responsibilities is its own sidebar page, not home.
 */
export function useCompanyHomePath(): { path: CompanyHomePath; loaded: boolean; error: unknown; retry: () => void } {
  const flag = useResponsibilitiesEnabled();
  const resolved = resolveCompanyHomePath(flag);
  return { path: resolved ?? HOME_PATH, loaded: resolved !== null, error: flag.error, retry: flag.retry };
}
