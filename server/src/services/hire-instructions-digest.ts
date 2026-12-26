import { createHash } from "node:crypto";

export interface HireInstructionsDigest {
  entryFile: string;
  files: Record<string, string>;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function hireInstructionsDigest(
  bundle: { files: Record<string, string>; entryFile?: string } | null | undefined,
): HireInstructionsDigest | null {
  if (!bundle) return null;
  const entryFile = bundle.entryFile ?? "AGENTS.md";
  const files: Record<string, string> = Object.create(null);
  for (const name of Object.keys(bundle.files).sort()) files[name] = sha256(bundle.files[name] ?? "");
  if (!Object.prototype.hasOwnProperty.call(files, entryFile)) files[entryFile] = sha256("");
  return { entryFile, files };
}
