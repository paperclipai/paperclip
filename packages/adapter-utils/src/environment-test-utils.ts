import path from "node:path";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestResult,
} from "./types.js";
import { firstNonEmptyLine, truncateText } from "./text-utils.js";

export function summarizeEnvironmentStatus(
  checks: readonly AdapterEnvironmentCheck[],
): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

export function commandLooksLike(command: string, expected: string): boolean {
  const base = path.basename(command).toLowerCase();
  return base === expected || base === `${expected}.cmd` || base === `${expected}.exe`;
}

export function summarizeProbeDetail(
  stdout: string,
  stderr: string,
  parsedError: string | null,
  maxChars = 240,
): string | null {
  const raw = parsedError?.trim() || firstNonEmptyLine(stderr) || firstNonEmptyLine(stdout);
  if (!raw) return null;
  return truncateText(raw.replace(/\s+/g, " ").trim(), maxChars);
}
