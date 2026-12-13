import { normalizeDeploymentBasePath, withDeploymentBasePath } from "@paperclipai/shared/deployment-base-path";
import fs from "node:fs";
import path from "node:path";
import { applyUiBranding } from "./ui-branding.js";

export function readBrandedStaticIndexHtml(uiDist: string): string {
  const prefix = normalizeDeploymentBasePath(process.env.PAPERCLIP_BASE_PATH);
  const html = fs.readFileSync(path.join(uiDist, "index.html"), "utf-8");
  // Vite emits relative entry assets. Resolve HTML asset tags from the
  // deployment root even when a nested SPA route serves this document.
  const assets = html.replace(/<(script|link)\b[^>]*>/gi, (tag) =>
    tag.replace(/\b(src|href)="(?:\.\/|\/(?!\/))([^"]+)"/g,
      (_match, attribute: string, asset: string) => `${attribute}="${withDeploymentBasePath("/" + asset, prefix)}"`));
  return applyUiBranding(assets.replace(/<head>/i,
    (head) => `${head}\n    <meta name="paperclip-base-path" content="${prefix}" />`));
}
