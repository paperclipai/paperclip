export type SidebarVisibility = "always" | "badged" | "more";
export type SidebarBadgeStyle = "count" | "dot";

export function sidebarPlacement(
  defaultVisibility: "always" | "more",
  preference: SidebarVisibility | undefined,
  badge?: number,
): "sidebar" | "more" {
  const visibility = preference === "badged" && badge === undefined ? defaultVisibility : preference ?? defaultVisibility;
  return visibility === "always" || (visibility === "badged" && (badge ?? 0) > 0) ? "sidebar" : "more";
}
