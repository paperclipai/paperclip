import {
  getConnectableAppDefinition,
  googleWorkspaceToolTitle,
  isCatalogEntryOffered,
  recommendedDefaultsForApp,
  type ToolCatalogEntry,
} from "@paperclipai/shared";

export function withoutUnavailableActions(
  ids: Iterable<string>,
  catalog: ReadonlyArray<Pick<ToolCatalogEntry, "id" | "status" | "quarantineReason">>,
): string[] {
  const unavailable = new Set(catalog.filter((entry) => !isCatalogEntryOffered(entry)).map((entry) => entry.id));
  return [...ids].filter((id) => !unavailable.has(id));
}

/**
 * Apply one permission to a set of actions in a single change.
 *
 * Every save rewrites the connection's whole enabled/ask-first set, so a
 * group control must not issue one save per action: each would start from the
 * same render and the last would overwrite the rest.
 */
export function actionPermissionMutation(
  ids: string[],
  next: "off" | "allowed" | "ask",
  enabledIds: Set<string>,
  askFirstIds: Set<string>,
) {
  const enabled = new Set(enabledIds);
  const askFirst = new Set(askFirstIds);
  for (const id of ids) {
    if (next === "off") {
      enabled.delete(id);
      askFirst.delete(id);
    } else {
      enabled.add(id);
      if (next === "ask") askFirst.add(id);
      else askFirst.delete(id);
    }
  }
  return { enabled, askFirst };
}

export function quarantinedReviewMutation(input: {
  quarantined: ReadonlyArray<Pick<ToolCatalogEntry, "id" | "riskLevel">>;
  allowedIds: string[];
  enabledIds: Set<string>;
  askFirstIds: Set<string>;
  appSlug?: string | null;
  methodKey?: string | null;
}) {
  const quarantinedIds = new Set(input.quarantined.map((entry) => entry.id));
  const quarantinedById = new Map(input.quarantined.map((entry) => [entry.id, entry]));
  const allowedSet = new Set(input.allowedIds);
  const enabled = new Set([...input.enabledIds].filter((id) => !quarantinedIds.has(id)));
  const askFirst = new Set(
    [...input.askFirstIds].filter((id) => !quarantinedIds.has(id) || allowedSet.has(id)),
  );
  const appDef = input.appSlug ? getConnectableAppDefinition(input.appSlug) : null;
  const recommended = appDef ? recommendedDefaultsForApp(appDef, input.methodKey) : null;
  const defaultAskFirstRisks = new Set(
    Array.isArray(recommended?.askFirstRiskLevels)
      ? recommended.askFirstRiskLevels.filter((level): level is string => typeof level === "string")
      : [],
  );
  for (const id of input.allowedIds) {
    enabled.add(id);
    const entry = quarantinedById.get(id);
    if (entry && defaultAskFirstRisks.has(entry.riskLevel)) {
      askFirst.add(id);
    }
  }
  return { enabled, askFirst, reviewed: quarantinedIds };
}

export function actionLabel(entry: { toolName: string; title?: string | null }): string {
  return googleWorkspaceToolTitle(entry.toolName, entry.title) ?? entry.toolName;
}
