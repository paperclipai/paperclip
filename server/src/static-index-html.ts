import fs from "node:fs";
import path from "node:path";
import { applyRouteOpenGraph } from "./open-graph.js";
import { applyUiBranding } from "./ui-branding.js";

export function readBrandedStaticIndexHtml(
  uiDist: string,
  pathname = "/",
  publicOrigin?: string | null,
): string {
  const branded = applyUiBranding(fs.readFileSync(path.join(uiDist, "index.html"), "utf-8"));
  return applyRouteOpenGraph(branded, pathname, publicOrigin);
}
