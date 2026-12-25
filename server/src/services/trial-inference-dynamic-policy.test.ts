import { describe, expect, it, vi } from "vitest";
import { agents, connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { createCloudTrialInferenceController } from "./cloud-trial-inference.js";
import { migrateCloudTrialAgents } from "./cloud-trial-migration.js";
import { createCloudTrialState } from "./cloud-trial-types.js";

function createFakeMigrationDb(params: {
  companyId: string;
  connectionId: string;
  grantId: string;
  agentId: string;
}) {
  const select = vi.fn(() => ({
    from: (table: unknown) => {
      if (table === connectionGrants) {
        return {
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  connection: {
                    id: params.connectionId,
                    companyId: params.companyId,
                    connectionPurpose: "ai",
                    enabled: true,
                    status: "active",
                  },
                  grant: {
                    id: params.grantId,
                    companyId: params.companyId,
                    connectionId: params.connectionId,
                    kind: "company",
                    status: "active",
                    subjectUserId: null,
                  },
                },
              ],
            }),
          }),
        };
      }
      if (table === agents) {
        return {
          where: async () => [
            {
              id: params.agentId,
              companyId: params.companyId,
              name: "Trial Agent",
              role: "ceo",
              title: null,
              status: "idle",
              adapterType: "paperclip_runner",
              adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" },
              runtimeConfig: { cloudTrialInference: true },
            },
          ],
        };
      }
      if (table === toolConnections) {
        return {
          where: () => ({
            limit: async () => [],
          }),
        };
      }
      return {
        where: async () => [],
      };
    },
  }));
  const update = vi.fn();
  const insert = vi.fn();
  const del = vi.fn();
  return {
    db: { select, update, insert, delete: del } as unknown as Db,
    update,
    insert,
    del,
  };
}

describe("trial inference dynamic policy fail-closed behavior", () => {
  it("returns defaultModel: null when no trial plugin or env default is configured", async () => {
    const controller = createCloudTrialInferenceController({ env: {} });
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    } as unknown as Db;

    const status = await controller.getCompanyStatus(fakeDb, "company-no-plugin");
    expect(status.enabled).toBe(false);
    expect(status.status).toBe("disabled");
    expect(status.defaultModel).toBeNull();
    expect(status.migrationTargetModels).toBeUndefined();
  });

  it("fails closed on migrateCloudTrialAgents before mutating installs or agents when no migration model is supplied", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const connectionId = "00000000-0000-4000-8000-000000000002";
    const grantId = "00000000-0000-4000-8000-000000000003";
    const agentId = "00000000-0000-4000-8000-000000000004";
    const { db, update, insert, del } = createFakeMigrationDb({
      companyId,
      connectionId,
      grantId,
      agentId,
    });
    const state = createCloudTrialState({ env: {} });

    await expect(
      migrateCloudTrialAgents(
        db,
        companyId,
        {
          connectionId,
          grantId,
          provider: "anthropic",
          method: "subscription",
          ownership: "personal",
          resumeBlockedWork: false,
        },
        { userId: "user-1" },
        state,
        undefined,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HttpError
        && err.status === 400
        && (err.details as { code?: string } | undefined)?.code === "cloud_trial_migration_model_required",
    );

    expect(update).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});
