import { getAppDefinitionForApplicationKey, isConnectorFeatureEnabled } from "@paperclipai/shared";
import { instanceSettingsService } from "../../instance-settings.js";
import type { Db } from "@paperclipai/db";
import { toolConnections } from "@paperclipai/db";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../../../errors.js";
import { isRetiredComposioConnection, RETIRED_COMPOSIO_MESSAGE, isRetiredGoogleSheetsRobotConnection, RETIRED_GOOGLE_SHEETS_ROBOT_MESSAGE } from "@paperclipai/shared";
import { readCachedToolApplicationById } from "../../tool-access-read-cache.js";

export function assertSupportedConnection(connection: typeof toolConnections.$inferSelect) {
  if (isRetiredComposioConnection(connection)) {
    throw unprocessable(RETIRED_COMPOSIO_MESSAGE, { code: "composio_broker_retired" });
  }
  if (isRetiredGoogleSheetsRobotConnection(connection)) {
    throw unprocessable(RETIRED_GOOGLE_SHEETS_ROBOT_MESSAGE, { code: "google_sheets_robot_retired" });
  }
}

export function connectionSetupApp(applicationKey: unknown, sourceTemplateKey: unknown) {
  return applicationKey != null ? getAppDefinitionForApplicationKey(applicationKey)
    : typeof sourceTemplateKey === "string" ? getAppDefinitionForApplicationKey(sourceTemplateKey) : null;
}

export function createConnectionSetupPolicy(db: Db) {
  async function assertExperimentalConnectorSetupEnabled(provider: unknown, _existing = false) {
    const app = typeof provider === "string" ? getAppDefinitionForApplicationKey(provider) : null;
    if (!app?.experimentalFeatureKey) return;
    const settings = await instanceSettingsService(db).getExperimental();
    if (!isConnectorFeatureEnabled(app, settings)) {
      throw forbidden(`${app.name} is unavailable on this instance`, { code: "connector_disabled" });
    }
  }

  async function assertConnectorConnectionSetupEnabled(connection: { config?: Record<string, unknown>; transportConfig?: Record<string, unknown>; applicationId?: string; companyId?: string; status?: string }, applicationKey?: unknown) {
    let resolvedApplicationKey = applicationKey;
    if (resolvedApplicationKey == null && connection.applicationId && connection.companyId) {
      const application = await readCachedToolApplicationById(db, connection.applicationId);
      resolvedApplicationKey =
        application && application.companyId === connection.companyId
          ? application.applicationKey
          : undefined;
    }
    const marker = connection.config?.sourceTemplateKey ?? connection.transportConfig?.sourceTemplateKey;
    const app = connectionSetupApp(resolvedApplicationKey, marker);
    if (app) await assertExperimentalConnectorSetupEnabled(app.slug, connection.status !== "draft");
  }
  return { assertExperimentalConnectorSetupEnabled, assertConnectorConnectionSetupEnabled };
}
export type ConnectionSetupPolicy = ReturnType<typeof createConnectionSetupPolicy>;
