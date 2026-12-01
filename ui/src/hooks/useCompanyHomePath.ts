import { HOME_PATH, resolveCompanyHomePath, type CompanyHomePath } from "@/lib/company-home";
import { useResponsibilitiesEnabled } from "./useResponsibilitiesEnabled";

/**
 * The company-relative home path (`/home` or `/responsibilities`).
 *
 * `path` falls back to Home while the flag loads so links always have a
 * target; redirects should wait for `loaded` (or use `CompanyHomeRedirect`)
 * to avoid landing on Home and then jumping to Responsibilities.
 */
export function useCompanyHomePath(): { path: CompanyHomePath; loaded: boolean; error: unknown; retry: () => void } {
  const flag = useResponsibilitiesEnabled();
  const resolved = resolveCompanyHomePath(flag);
  return { path: resolved ?? HOME_PATH, loaded: resolved !== null, error: flag.error, retry: flag.retry };
}
