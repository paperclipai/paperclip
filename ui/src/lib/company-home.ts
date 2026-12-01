/**
 * The company home: where the app lands when no other page was asked for
 * (company root, company switch, a gated page whose flag is off).
 *
 * Home (the greeting and task composer) is always home; the old `/dashboard`
 * URL redirects here. The experimental Responsibilities overview is its own
 * page in the sidebar, never the landing page. This is the only place that
 * decision is made.
 */
export const HOME_PATH = "/home";
export const RESPONSIBILITIES_PATH = "/responsibilities";

export type CompanyHomePath = typeof HOME_PATH;

/**
 * Company-relative home path. It still takes the Responsibilities flag so
 * callers keep one shape, and still returns `null` while that flag loads so
 * redirects never fire before settings are known; the flag itself no longer
 * moves home.
 */
export function resolveCompanyHomePath(flag: { enabled: boolean; loaded: boolean }): CompanyHomePath | null {
  if (!flag.loaded) return null;
  return HOME_PATH;
}
