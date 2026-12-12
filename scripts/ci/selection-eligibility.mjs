import { lstatSync } from "node:fs";
import path from "node:path";
import { productInputs } from "../../.github/scripts/ci-inputs.mjs";

export function selectionEligibility(plan, root = process.cwd()) {
  if (plan?.version !== 1 || plan.mode !== "enabled" || plan.forceReason) return "Full/shadow/forced task plan";
  if (!Array.isArray(plan.changed) || !plan.changed.length) return "Incomplete comparison";
  const changed = productInputs(plan.changed);
  if (!changed.length) return "Documentation-only diff";
  for (const file of changed) {
    if (!/^(?:ui\/src|server\/src|cli\/src|packages\/.+\/src)\/.+\.[cm]?[jt]sx?$/.test(file)
      || /(?:^|\/)(?:vite|vitest)\.(?:config|setup)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/i.test(file)
      || file.split("/").includes("..")) return `Broad input: ${file}`;
    try {
      if (!lstatSync(path.join(root, file)).isFile()) return `Non-regular source: ${file}`;
    } catch { return `Deleted or missing source: ${file}`; }
  }
  return null;
}
