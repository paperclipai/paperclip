import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { chatEndpointLeases, chatEndpoints } from "@paperclipai/db";
import { createChatReceiverOwnership } from "../../services/chat-channels/runtime/ownership.js";
import type {
  DiscordGatewayOwnership,
  RuntimeContext,
} from "../../services/chat-channels/runtime-types.js";
import { createChatChannelHarness } from "./harness.js";
import {
  type TestDb,
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  fakeDiscordFetch,
  uniqueDiscordApplicationId,
} from "./providers.js";

describeEmbeddedPostgres("chat channels: discord gateway shutdown lease", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });
  const { seedCompany, createService } = h;

  it("holds the Discord Gateway lease row until runtime shutdown resolves", async () => {
    const fixture = await seedCompany();
    const applicationId = uniqueDiscordApplicationId();
    const guildId = "1457808928258658549";
    const providerFetch = fakeDiscordFetch(
      applicationId,
      guildId,
    ) as typeof globalThis.fetch;
    const ownerRuntime = new FakeChatSdkRuntime();
    const owner = createService(ownerRuntime, providerFetch);
    const endpoint = await owner.service.create(
      fixture.companyId,
      { provider: "discord", assignedAgentId: fixture.assignedAgentId },
      "owner-user",
    );
    await owner.service.configure(
      endpoint.id,
      {
        action: "configure",
        credentials: {
          applicationId,
          botToken: "discord-secret",
          guildId,
        },
      },
      "owner-user",
    );
    const ownedRuntime = ownerRuntime.endpoints.get(endpoint.id);
    if (!ownedRuntime) {
      throw new Error("Expected Discord Gateway owner runtime");
    }

    let enteredShutdown!: () => void;
    const shutdownEntered = new Promise<void>((resolve) => {
      enteredShutdown = resolve;
    });
    let releaseShutdown!: () => void;
    const shutdownReleased = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const baseShutdown = ownerRuntime.shutdown.bind(ownerRuntime);
    vi.spyOn(ownerRuntime, "shutdown").mockImplementation(async () => {
      enteredShutdown();
      await shutdownReleased;
      return await baseShutdown();
    });

    const standbyRuntime = new FakeChatSdkRuntime();
    const standby = createService(standbyRuntime, providerFetch);
    let ownerShutdownSettled = false;
    const shuttingDown = owner.service.shutdown().then(() => {
      ownerShutdownSettled = true;
    });

    try {
      await shutdownEntered;
      expect(ownerShutdownSettled).toBe(false);
      await expect(
        db
          .select({ token: chatEndpointLeases.token })
          .from(chatEndpointLeases)
          .where(
            and(
              eq(chatEndpointLeases.endpointId, endpoint.id),
              eq(chatEndpointLeases.leaseKey, "discord_gateway_runtime"),
            ),
          ),
      ).resolves.toHaveLength(1);
      const beforeRelease = await standby.service.reconcileProviderRuntimes();
      expect(beforeRelease.ownedElsewhere).toBeGreaterThanOrEqual(1);
      expect(beforeRelease.failed).toBe(0);
      expect(standbyRuntime.endpoints.has(endpoint.id)).toBe(false);

      releaseShutdown();
      await shuttingDown;
      expect(ownerShutdownSettled).toBe(true);
      await expect(
        db
          .select({ token: chatEndpointLeases.token })
          .from(chatEndpointLeases)
          .where(eq(chatEndpointLeases.endpointId, endpoint.id)),
      ).resolves.toEqual([]);
      const takeover = await standby.service.reconcileProviderRuntimes();
      expect(takeover).toMatchObject({ ownedElsewhere: 0, failed: 0 });
      expect(standbyRuntime.endpoints.has(endpoint.id)).toBe(true);
    } finally {
      releaseShutdown();
      await shuttingDown.catch(() => undefined);
      await standby.service.shutdown();
    }
  });

  it("releases a held Discord Gateway lease when in-flight initialization fails during shutdown", async () => {
    const fixture = await seedCompany();
    const applicationId = uniqueDiscordApplicationId();
    const guildId = "1457808928258658549";
    const providerFetch = fakeDiscordFetch(
      applicationId,
      guildId,
    ) as typeof globalThis.fetch;

    const ownerRuntime = new FakeChatSdkRuntime();
    const owner = createService(ownerRuntime, providerFetch);
    const endpoint = await owner.service.create(
      fixture.companyId,
      { provider: "discord", assignedAgentId: fixture.assignedAgentId },
      "owner-user",
    );

    let enteredReplace!: () => void;
    const replaceEntered = new Promise<void>((resolve) => {
      enteredReplace = resolve;
    });
    let rejectReplace!: (error: Error) => void;
    const replaceGate = new Promise<never>((_resolve, reject) => {
      rejectReplace = reject;
    });
    vi.spyOn(ownerRuntime, "replaceEndpoint").mockImplementation(async () => {
      enteredReplace();
      return await replaceGate;
    });

    let enteredRuntimeShutdown!: () => void;
    const runtimeShutdownEntered = new Promise<void>((resolve) => {
      enteredRuntimeShutdown = resolve;
    });
    let releaseRuntimeShutdown!: () => void;
    const runtimeShutdownGate = new Promise<void>((resolve) => {
      releaseRuntimeShutdown = resolve;
    });
    const baseRuntimeShutdown = ownerRuntime.shutdown.bind(ownerRuntime);
    vi.spyOn(ownerRuntime, "shutdown").mockImplementation(async () => {
      enteredRuntimeShutdown();
      await runtimeShutdownGate;
      return await baseRuntimeShutdown();
    });

    const configuring = owner.service
      .configure(
        endpoint.id,
        {
          action: "configure",
          credentials: {
            applicationId,
            botToken: "discord-secret",
            guildId,
          },
        },
        "owner-user",
      )
      .catch((error) => error);

    let shuttingDown: Promise<void> | undefined;
    try {
      await replaceEntered;
      // Ownership was acquired before replaceEndpoint was entered; verify the
      // lease row exists, then shut down while failing replaceEndpoint.
      await expect(
        db
          .select({ token: chatEndpointLeases.token })
          .from(chatEndpointLeases)
          .where(
            and(
              eq(chatEndpointLeases.endpointId, endpoint.id),
              eq(chatEndpointLeases.leaseKey, "discord_gateway_runtime"),
            ),
          ),
      ).resolves.toHaveLength(1);

      shuttingDown = owner.service.shutdown();
      await runtimeShutdownEntered;
      rejectReplace(
        new Error("controlled replaceEndpoint failure during shutdown"),
      );
      const failure = await configuring;
      expect(failure).toBeInstanceOf(Error);

      // stopDiscordGatewayOwnership ran during shutdown and must keep the row
      // intact until runtime.shutdown() finishes.
      await expect(
        db
          .select({ token: chatEndpointLeases.token })
          .from(chatEndpointLeases)
          .where(
            and(
              eq(chatEndpointLeases.endpointId, endpoint.id),
              eq(chatEndpointLeases.leaseKey, "discord_gateway_runtime"),
            ),
          ),
      ).resolves.toHaveLength(1);

      releaseRuntimeShutdown();
      await shuttingDown;
      await expect(
        db
          .select({ token: chatEndpointLeases.token })
          .from(chatEndpointLeases)
          .where(eq(chatEndpointLeases.endpointId, endpoint.id)),
      ).resolves.toEqual([]);
    } finally {
      rejectReplace(new Error("cleanup"));
      releaseRuntimeShutdown();
      await configuring;
      await shuttingDown?.catch(() => undefined);
    }
  });

  it("keeps stopped ownership entries in the map during shutdown until post-shutdown release", async () => {
    const fixture = await seedCompany();
    const applicationId = uniqueDiscordApplicationId();
    const guildId = "1457808928258658549";
    const ownerRuntime = new FakeChatSdkRuntime();
    const owner = createService(
      ownerRuntime,
      fakeDiscordFetch(applicationId, guildId) as typeof globalThis.fetch,
    );
    const created = await owner.service.create(
      fixture.companyId,
      { provider: "discord", assignedAgentId: fixture.assignedAgentId },
      "owner-user",
    );
    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, created.id));
    if (!endpoint) throw new Error("Expected created Discord endpoint");

    const ownershipMap = new Map<string, DiscordGatewayOwnership>();
    const stopTasks = new Set<Promise<void>>();
    let shuttingDown = false;
    const ownershipApi = createChatReceiverOwnership(db, {
      runtime: {
        get: () => null,
        removeEndpoint: async () => false,
      },
      runtimeVersions: new Map(),
      runtimeCallbackEndpoint: async () => null,
      redactError: (error) => String(error),
      leasedChatProvider: () => true,
      discordGatewayOwnerships: ownershipMap,
      discordGatewayStopTasks: stopTasks,
      isShuttingDown: () => shuttingDown,
      isRuntimeInitializing: () => false,
    });

    const context: RuntimeContext = {
      credentialFingerprint: "fp-shutdown-map",
      discordGatewayOwned: true,
      generation: 1,
      localEpoch: 1,
      version: "fp-shutdown-map:1",
    };
    const acquired = await ownershipApi.acquireDiscordGatewayOwnership(
      endpoint,
      context,
      false,
    );
    expect(acquired).not.toBeNull();
    if (!acquired) return;
    expect(ownershipMap.get(endpoint.id)).toBe(acquired);

    shuttingDown = true;
    await ownershipApi.stopDiscordGatewayOwnership(acquired, {
      removeRuntime: false,
    });

    // Stopping during shutdown must neither delete the map entry nor remove
    // the lease row early, so service shutdown's release pass still sees it.
    expect(ownershipMap.get(endpoint.id)).toBe(acquired);
    await expect(
      db
        .select({ token: chatEndpointLeases.token })
        .from(chatEndpointLeases)
        .where(eq(chatEndpointLeases.endpointId, endpoint.id)),
    ).resolves.toEqual([{ token: acquired.token }]);

    await ownershipApi.releaseDiscordGatewayLeaseRow(acquired);
    ownershipMap.clear();
    await expect(
      db
        .select({ token: chatEndpointLeases.token })
        .from(chatEndpointLeases)
        .where(eq(chatEndpointLeases.endpointId, endpoint.id)),
    ).resolves.toEqual([]);
  });
});
