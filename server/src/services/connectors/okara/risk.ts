import type { ToolRiskLevel } from "@paperclipai/shared";

const DESTRUCTIVE_VERB =
  /(?:^|-)(?:delete|remove|destroy|unpublish|publish|spend|launch|activate|cancel|revoke)(?:$|-)/;

/**
 * Okara serves a dynamic hosted MCP catalog without a static public tool list.
 * Destructive, publishing, and ad-spend hints or verbs classify as destructive;
 * only tools the provider explicitly marks read-only (without destructive or
 * write hints/verbs) classify as read; unlisted or unannotated tools fail
 * closed to write.
 */
export function okaraRisk(tool: {
  name: string;
  annotations?: Record<string, unknown>;
}): ToolRiskLevel {
  const annotations = tool.annotations ?? {};
  const normalized = tool.name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[:._-]+/g, "-");
  if (
    annotations.destructiveHint === true ||
    annotations.destructive === true ||
    DESTRUCTIVE_VERB.test(normalized)
  ) {
    return "destructive";
  }
  if (annotations.readOnlyHint === false || annotations.writeHint === true) {
    return "write";
  }
  return annotations.readOnlyHint === true ? "read" : "write";
}
