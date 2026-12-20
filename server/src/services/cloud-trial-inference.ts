import type { Db } from "@paperclipai/db";
import type { MigrateCloudTrialAgentsInput } from "@paperclipai/shared";
import type { AuthorizationActor } from "./authorization.js";
import type { CloudInstanceEnv } from "./cloud-instance.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  createCloudTrialKeyStore,
  isCloudTrialExhaustedError,
  isCloudTrialGateError,
  isCloudTrialWorkRequiresModelError,
} from "./cloud-trial-key-store.js";
import {
  migrateCloudTrialAgents,
  type CloudTrialMigrationActor,
} from "./cloud-trial-migration.js";
import {
  createCloudTrialProxy,
  type PreparedCloudTrialFastResponse,
  type PreparedCloudTrialRuntime,
} from "./cloud-trial-proxy.js";
import {
  assertCloudTrialInferenceEligible as assertCloudTrialInferenceEligibleWithKeyStore,
  assertCompanyTrialLlmNotBlocked,
  getCompanyCloudTrialStatus,
  holdIssueForCloudTrialWorkGate,
  isCloudTrialWorkGateExecutableStatus,
  isCloudTrialWorkGateExemptOriginKind,
  isCompanyOnTrialOnlyInference,
  resolveEffectiveOnboardingConfig,
} from "./cloud-trial-status.js";

export {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  isCloudTrialExhaustedError,
  isCloudTrialWorkRequiresModelError,
  isCloudTrialGateError,
  isCloudTrialWorkGateExecutableStatus,
  isCloudTrialWorkGateExemptOriginKind,
  type PreparedCloudTrialFastResponse,
  type PreparedCloudTrialRuntime,
};

export function assertCloudTrialInferenceEligible(db: Db, companyId: string): Promise<void> {
  return getDefaultCloudTrialInferenceController().assertEligible(db, companyId);
}

export interface CloudTrialInferenceOptions {
  env?: CloudInstanceEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export function createCloudTrialInferenceController(opts: CloudTrialInferenceOptions = {}) {
  const keyStore = createCloudTrialKeyStore(opts);
  const proxy = createCloudTrialProxy(keyStore);

  return {
    prepareCloudTrialRuntime: proxy.prepareCloudTrialRuntime,
    isCloudTrialFastResponseEligible: proxy.isCloudTrialFastResponseEligible,
    prepareCloudTrialFastResponse: proxy.prepareCloudTrialFastResponse,
    getFastResponseModel: proxy.getFastResponseModel,
    proxyOpenRouterRequest: proxy.proxyOpenRouterRequest,
    resolveOnboardingConfig: (db: Db, options: { forceRefresh?: boolean } = {}) =>
      resolveEffectiveOnboardingConfig(db, keyStore, options),
    assertEligible: (db: Db, companyId: string) =>
      assertCloudTrialInferenceEligibleWithKeyStore(db, companyId, keyStore),
    isCompanyOnTrialOnlyInference: (db: Db, companyId: string) =>
      isCompanyOnTrialOnlyInference(db, companyId),
    holdIssueForWorkGate: (
      db: Db,
      companyId: string,
      issue: {
        id: string;
        identifier: string | null;
        title: string;
        assigneeAgentId: string | null;
      },
    ) => holdIssueForCloudTrialWorkGate(db, companyId, issue, keyStore),
    assertTrialLlmNotBlocked: (db: Db, companyId: string, agentId: string) =>
      assertCompanyTrialLlmNotBlocked(db, companyId, agentId, keyStore),
    getCompanyStatus: (
      db: Db,
      companyId: string,
      options: {
        refreshUsage?: boolean;
        actor?: AuthorizationActor;
        pluginWorkerManager?: PluginWorkerManager;
      } = {},
    ) => getCompanyCloudTrialStatus(db, companyId, keyStore, options),
    migrateTrialAgents: async (
      db: Db,
      companyId: string,
      input: MigrateCloudTrialAgentsInput,
      actor: CloudTrialMigrationActor,
      options: { pluginWorkerManager?: PluginWorkerManager } = {},
    ) => {
      const result = await migrateCloudTrialAgents(db, companyId, input, actor, keyStore, options);
      const migratedAgentIds = result.agents.map((a) => a.agentId);
      if (migratedAgentIds.length > 0) {
        proxy.revokeAgentTokens(companyId, migratedAgentIds);
      }
      return result;
    },
    revokeAgentTokens: proxy.revokeAgentTokens,
    markExhausted: keyStore.markExhausted,
    probeOpenRouterUsage: keyStore.probeOpenRouterUsage,
    _resetForTests: () => {
      proxy.clearTokens();
      keyStore._resetForTests();
    },
  };
}

export type CloudTrialInferenceController = ReturnType<
  typeof createCloudTrialInferenceController
>;

let defaultController: CloudTrialInferenceController | null = null;

export function setDefaultCloudTrialInferenceController(
  controller: CloudTrialInferenceController,
): void {
  defaultController = controller;
}

export function getDefaultCloudTrialInferenceController(): CloudTrialInferenceController {
  if (!defaultController) {
    defaultController = createCloudTrialInferenceController();
  }
  return defaultController;
}
