import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createDiscordCommands } from "./commands.js";

describe("Discord registration after credential lease acquisition", () => {
  it.each([false, true])("rechecks current gateway state and preserves forced setup (%s)", async force => {
    const endpoint = {
      id: "endpoint", companyId: "company", connectionId: "connection",
      provider: "discord", status: "active", botExternalId: "application",
      providerAccountId: "guild", healthMessage: "Connected",
    };
    const endpointRecord = vi.fn(async () => ({ endpoint, credentialSecretRefs: [] }));
    const resolveCredentialRefs = vi.fn(async () => { throw new Error("synthetic resolver stop"); });
    const assertOwned = vi.fn(async () => {});
    const lease = { assertOwned };
    let disconnectOnLease = false;
    const withCredentialMutationLease = vi.fn(async (_endpoint: unknown, reconcile: (guard: typeof lease) => Promise<void>) => {
      if (disconnectOnLease) endpoint.healthMessage = "Discord Gateway disconnected; reconnecting";
      await reconcile(lease);
    });
    const commands = createDiscordCommands({} as Db, {
      endpointRecord, resolveCredentialRefs, withCredentialMutationLease,
      runtimeContextForRecord: () => ({ generation: 1 }),
    } as unknown as Parameters<typeof createDiscordCommands>[1]);
    // The positive control reaches the resolver and audit boundary.
    await commands.reconcileDiscordCommands(endpoint.id);
    expect(resolveCredentialRefs).toHaveBeenCalledOnce();
    resolveCredentialRefs.mockClear(); assertOwned.mockClear();
    disconnectOnLease = true;
    await commands.reconcileDiscordCommands(endpoint.id, undefined, force);
    expect(endpointRecord).toHaveBeenCalledTimes(4);
    expect(resolveCredentialRefs).toHaveBeenCalledTimes(force ? 1 : 0);
    expect(assertOwned).toHaveBeenCalledTimes(force ? 1 : 0);
  });
});
