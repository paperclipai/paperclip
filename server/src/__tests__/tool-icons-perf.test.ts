import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  companies,
  createDb,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  clearCompanyProviderToolIconsCache,
  listCompanyProviderToolIcons,
} from "../services/tool-access/catalog/icons.js";
import { assignedToolName } from "../services/native-runtime/assigned-mcp-tools.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("listCompanyProviderToolIcons performance and contract", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId = "";
  let applicationId = "";
  let connectionId = "";
  let peerConnectionId = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-tool-icons-perf-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    await database?.cleanup();
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    clearCompanyProviderToolIconsCache(db);
    companyId = randomUUID();
    applicationId = randomUUID();
    connectionId = randomUUID();
    peerConnectionId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Icons Perf Co",
      issuePrefix: `IP${companyId.slice(0, 6)}`,
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: "acme-mcp",
      name: "Acme MCP",
      type: "mcp_http",
      status: "active",
    });
    await db.insert(toolConnections).values([
      {
        id: connectionId,
        companyId,
        applicationId,
        name: "Acme Default",
        uid: randomUUID(),
        transport: "mcp_remote",
        authKind: "none",
        enabled: true,
        status: "active",
        config: {
          largeBlob: "x".repeat(8192),
          paperclipPeerToolNamespace: 12345,
        },
      },
      {
        id: peerConnectionId,
        companyId,
        applicationId,
        name: "Peer Connection",
        uid: randomUUID(),
        transport: "mcp_remote",
        authKind: "none",
        enabled: true,
        status: "active",
        config: {
          largeBlob: "y".repeat(8192),
          paperclipPeerToolNamespace: "peer-custom-ns",
        },
      },
    ]);

    const sharedIcons = [
      { src: "https://cdn.example.com/shared.png", mimeType: "image/png", sizes: ["32x32"] },
      { src: "data:image/svg+xml;base64,PHN2Zy8+", theme: "dark" as const },
    ];
    await db.insert(toolCatalogEntries).values([
      {
        companyId,
        applicationId,
        connectionId,
        name: "list_items",
        toolName: "list_items",
        versionHash: "v1",
        status: "active",
        icons: sharedIcons,
      },
      {
        companyId,
        applicationId,
        connectionId,
        name: "get_item",
        toolName: "get_item",
        versionHash: "v1",
        status: "active",
        icons: sharedIcons,
      },
      {
        companyId,
        applicationId,
        connectionId: peerConnectionId,
        name: "peer_ping",
        toolName: "peer_ping",
        versionHash: "v1",
        status: "active",
        icons: [{ src: "https://cdn.example.com/peer.png", mimeType: "image/png" }],
      },
    ]);
  });

  it("projects only peerToolNamespace instead of the full toolConnections.config JSONB blob while preserving namespace rules", async () => {
    const projectedFields: Array<Record<string, unknown>> = [];
    const originalSelect = db.select.bind(db);
    vi.spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields) projectedFields.push(fields);
      return originalSelect(fields as never);
    }) as typeof db.select);

    const entries = await listCompanyProviderToolIcons(db, companyId, [connectionId, peerConnectionId]);
    expect(projectedFields).toHaveLength(1);
    const selectedValues = Object.values(projectedFields[0]!);
    expect(selectedValues).not.toContain(toolConnections.config);

    const defaultShort = connectionId.replace(/-/g, "").slice(0, 8);
    const peerShort = peerConnectionId.replace(/-/g, "").slice(0, 8);
    const byGateway = new Map(entries.map((entry) => [entry.gatewayToolName, entry]));

    const defaultGateway = `mcp.acme-mcp-${defaultShort}:list-items`;
    const peerGateway = `mcp.peer-custom-ns-${peerShort}:peer-ping`;
    expect(byGateway.get(defaultGateway)).toEqual({
      gatewayToolName: defaultGateway,
      nativeToolName: assignedToolName(defaultGateway),
      icons: [
        { src: "https://cdn.example.com/shared.png", mimeType: "image/png", sizes: ["32x32"] },
        { src: "data:image/svg+xml;base64,PHN2Zy8+", theme: "dark" },
      ],
    });
    expect(byGateway.get(peerGateway)).toEqual({
      gatewayToolName: peerGateway,
      nativeToolName: assignedToolName(peerGateway),
      icons: [{ src: "https://cdn.example.com/peer.png", mimeType: "image/png" }],
    });
  });

  it("deduplicates concurrent cold-cache queries for the same normalized connection set", async () => {
    let selectCount = 0;
    const originalSelect = db.select.bind(db);
    vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      selectCount += 1;
      return originalSelect(...args);
    }) as typeof db.select);

    const [first, second, third] = await Promise.all([
      listCompanyProviderToolIcons(db, companyId, [peerConnectionId, connectionId]),
      listCompanyProviderToolIcons(db, companyId, [connectionId, peerConnectionId, connectionId]),
      listCompanyProviderToolIcons(db, companyId, [connectionId, peerConnectionId]),
    ]);
    expect(selectCount).toBe(1);
    expect(first).toHaveLength(3);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });

  it("does not populate stale results when cache is cleared mid-flight", async () => {
    const originalSelect = db.select.bind(db);
    let selectCount = 0;
    let releaseQuery!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    let markRowsCaptured!: () => void;
    const rowsCaptured = new Promise<void>((resolve) => {
      markRowsCaptured = resolve;
    });
    let intercepted = false;
    vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      selectCount += 1;
      const builder = originalSelect(...args);
      if (!intercepted) {
        intercepted = true;
        const originalFrom = builder.from.bind(builder);
        builder.from = ((...fromArgs: Parameters<typeof originalFrom>) => {
          const query = originalFrom(...fromArgs);
          const originalThen = query.then.bind(query);
          query.then = ((onFulfilled, onRejected) =>
            Promise.resolve(originalThen((rows) => rows)).then(async (staleRows) => {
              markRowsCaptured();
              await gate;
              return onFulfilled ? onFulfilled(staleRows) : staleRows;
            }, onRejected)) as typeof query.then;
          return query;
        }) as typeof builder.from;
      }
      return builder;
    }) as typeof db.select);

    const staleRequest = listCompanyProviderToolIcons(db, companyId, [connectionId]);
    await rowsCaptured;
    await db
      .update(toolCatalogEntries)
      .set({ icons: [{ src: "https://cdn.example.com/updated.png", mimeType: "image/png" }] })
      .where(eq(toolCatalogEntries.connectionId, connectionId));
    clearCompanyProviderToolIconsCache(db, companyId);
    releaseQuery();
    const staleResult = await staleRequest;
    expect(staleResult.length).toBeGreaterThan(0);
    expect(staleResult.every((entry) => entry.icons[0]?.src === "https://cdn.example.com/shared.png")).toBe(true);

    const fresh = await listCompanyProviderToolIcons(db, companyId, [connectionId]);
    expect(selectCount).toBe(2);
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((entry) => entry.icons[0]?.src === "https://cdn.example.com/updated.png")).toBe(true);
  });
});
