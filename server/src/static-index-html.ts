import fs from "node:fs";
import path from "node:path";
import { resolveConfiguredBasePath } from "./base-path.js";
import { applyBasePathToHtml } from "./ui-base-path.js";
import { applyUiBranding } from "./ui-branding.js";

export function readBrandedStaticIndexHtml(
  uiDist: string,
  basePath: string = resolveConfiguredBasePath(),
): string {
  const html = applyUiBranding(fs.readFileSync(path.join(uiDist, "index.html"), "utf-8"));
  return applyBasePathToHtml(html, basePath);
}
