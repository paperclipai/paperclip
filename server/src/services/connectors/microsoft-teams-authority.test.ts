import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { forbidden } from "../../errors.js";
import {
  invalidateMicrosoftTeamsPreparationAuthority,
  isMicrosoftTeamsBotEnabled,
  memoizeMicrosoftTeamsPreparationRevision,
  registerMicrosoftTeamsTaskAuthority,
  resolveMicrosoftTeamsTaskAuthority,
  resolveMicrosoftTeamsTaskAuthorization,
  withMicrosoftTeamsPreparationScope,
  type MicrosoftTeamsTaskAuthority,
  type MicrosoftTeamsTaskBinding,
} from "./microsoft-teams-authority.js";
import { prepareMicrosoftTeamsEndpoints } from "./microsoft-teams-endpoint-preparation.js";

describe("microsoft-teams-authority", () => {
  it("evaluates strict enableMicrosoftTeamsBot experimental feature gate", () => {
    expect(isMicrosoftTeamsBotEnabled(null)).toBe(false);
    expect(isMicrosoftTeamsBotEnabled({})).toBe(false);
    expect(
      isMicrosoftTeamsBotEnabled({ enableChatConnectors: true }),
    ).toBe(false);
    expect(
      isMicrosoftTeamsBotEnabled({
        enableChatConnectors: true,
        enableMicrosoftTeamsBot: false,
      }),
    ).toBe(false);
    expect(
      isMicrosoftTeamsBotEnabled({
        enableChatConnectors: false,
        enableMicrosoftTeamsBot: true,
      }),
    ).toBe(true);
  });

  it("deduplicates authority and revision resolution within one run preparation scope", async () => {
    const fakeDb = {} as Db;
    const binding: MicrosoftTeamsTaskBinding = {
      companyId: randomUUID(),
      agentId: randomUUID(),
      runId: randomUUID(),
      issueId: randomUUID(),
    };
    const fakeAuthority = {
      endpoint: { id: randomUUID(), connectionId: randomUUID() },
      issueId: binding.issueId,
      conversation: null,
      userId: "owner-user",
      teamsUserId: randomUUID(),
      tenantId: randomUUID(),
      botAppId: randomUUID(),
      principalId: randomUUID(),
      deliveryId: null,
      identityContextId: "ctx-1",
      revision: "rev-1",
      workMode: "standard",
      clientId: randomUUID(),
      clientSecret: "secret",
    } as unknown as MicrosoftTeamsTaskAuthority;

    const resolveFn = vi.fn(async () => fakeAuthority);
    const authorizeFn = vi.fn(async () => fakeAuthority);
    const unregister = registerMicrosoftTeamsTaskAuthority(
      fakeDb,
      resolveFn,
      authorizeFn,
    );

    try {
      await withMicrosoftTeamsPreparationScope(
        fakeDb,
        {
          companyId: binding.companyId,
          agentId: binding.agentId,
          runId: binding.runId,
        },
        async () => {
          const [a, b] = await Promise.all([
            resolveMicrosoftTeamsTaskAuthority(fakeDb, binding),
            resolveMicrosoftTeamsTaskAuthority(fakeDb, binding),
          ]);
          expect(a).toBe(fakeAuthority);
          expect(b).toBe(fakeAuthority);
          expect(resolveFn).toHaveBeenCalledTimes(1);

          // Authorization reuses the resolved authority inside the same scope.
          const authz = await resolveMicrosoftTeamsTaskAuthorization(
            fakeDb,
            binding,
          );
          expect(authz).toBe(fakeAuthority);
          expect(authorizeFn).not.toHaveBeenCalled();

          const revCompute = vi.fn(async () => "digest-1");
          await Promise.all([
            memoizeMicrosoftTeamsPreparationRevision(
              fakeDb,
              binding,
              "k1",
              revCompute,
            ),
            memoizeMicrosoftTeamsPreparationRevision(
              fakeDb,
              binding,
              "k1",
              revCompute,
            ),
          ]);
          expect(revCompute).toHaveBeenCalledTimes(1);

          invalidateMicrosoftTeamsPreparationAuthority(fakeDb, binding);
          await resolveMicrosoftTeamsTaskAuthority(fakeDb, binding);
          expect(resolveFn).toHaveBeenCalledTimes(2);
        },
      );

      // Outside a preparation scope, every call resolves live authority directly.
      await resolveMicrosoftTeamsTaskAuthority(fakeDb, binding);
      expect(resolveFn).toHaveBeenCalledTimes(3);
    } finally {
      unregister();
    }
  });

  it("caches 403 denials within preparation scope while evicting transient errors", async () => {
    const fakeDb = {} as Db;
    const binding: MicrosoftTeamsTaskBinding = {
      companyId: randomUUID(),
      agentId: randomUUID(),
      runId: randomUUID(),
      issueId: randomUUID(),
    };
    let shouldFailTransiently = true;
    const resolveFn = vi.fn(async () => {
      if (shouldFailTransiently) {
        shouldFailTransiently = false;
        throw new Error("transient db timeout");
      }
      throw forbidden("No linked Teams account");
    });
    const unregister = registerMicrosoftTeamsTaskAuthority(fakeDb, resolveFn);
    try {
      await withMicrosoftTeamsPreparationScope(
        fakeDb,
        {
          companyId: binding.companyId,
          agentId: binding.agentId,
          runId: binding.runId,
        },
        async () => {
          await expect(
            resolveMicrosoftTeamsTaskAuthority(fakeDb, binding),
          ).rejects.toThrow("transient db timeout");
          await expect(
            resolveMicrosoftTeamsTaskAuthority(fakeDb, binding),
          ).rejects.toMatchObject({ status: 403 });
          await expect(
            resolveMicrosoftTeamsTaskAuthority(fakeDb, binding),
          ).rejects.toMatchObject({ status: 403 });
          expect(resolveFn).toHaveBeenCalledTimes(2);
        },
      );
    } finally {
      unregister();
    }
  });

  it("prepares at most two Teams endpoints concurrently and stops before the next pair on error", async () => {
    const endpoints = [
      { id: "ep-1", connectionId: "c-1" },
      { id: "ep-2", connectionId: "c-2" },
      { id: "ep-3", connectionId: "c-3" },
      { id: "ep-4", connectionId: "c-4" },
    ];
    let active = 0;
    let maxActive = 0;
    const ordered = await prepareMicrosoftTeamsEndpoints(
      endpoints,
      async (ep) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return [ep.id];
      },
    );
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(ordered).toEqual(["ep-1", "ep-2", "ep-3", "ep-4"]);

    const visited: string[] = [];
    await expect(
      prepareMicrosoftTeamsEndpoints(endpoints, async (ep) => {
        visited.push(ep.id);
        if (ep.id === "ep-2") throw new Error("pair-1 failure");
        return [ep.id];
      }),
    ).rejects.toThrow("pair-1 failure");
    expect(visited).toEqual(["ep-1", "ep-2"]);
  });
});
