import { cn } from "./utils";

export type DetailTitleSize = "page" | "drawer";

/**
 * Canonical title typography shared by primary detail headers (task page and
 * record detail page/drawer) so both surfaces stay visually aligned.
 */
export function detailTitleClassName(
  size: DetailTitleSize = "page",
  options?: { input?: boolean },
): string {
  return cn(
    "font-normal text-foreground",
    size === "page"
      ? options?.input
        ? "text-2xl md:text-2xl"
        : "text-2xl text-balance"
      : options?.input
        ? "text-xl md:text-xl"
        : "text-xl text-balance",
    "leading-normal",
  );
}
