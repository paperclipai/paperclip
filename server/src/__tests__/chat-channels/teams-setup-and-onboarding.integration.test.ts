import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  assets,
  authUsers,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatIdentityLinks,
  companyMemberships,
  instanceSettings,
  issues,
  principalPermissionGrants,
  toolConnections,
} from "@paperclipai/db";
import { resolveAgentAppearance } from "@paperclipai/shared";
import { idleChatHistoryChecks } from "../../services/chat-channels/idle-history-proof.js";
import {
  renderMicrosoftTeamsColorIcon,
  renderMicrosoftTeamsOutlineIcon,
} from "../../services/chat-channels/microsoft-teams/app-package.js";
import { createChatChannelHarness } from "./harness.js";
import {
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  makeMessage,
  makeThread,
  routesApp,
  type TestDb,
} from "./providers.js";

function readFlatZipEntries(zip: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= 0; i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const totalEntries = zip.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zip.readUInt32LE(eocdOffset + 16);

  const entries = new Map<string, Buffer>();
  let cursor = centralDirOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const compression = zip.readUInt16LE(cursor + 10);
    expect(compression).toBe(0); // STORE
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    expect(compressedSize).toBe(uncompressedSize);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const localHeaderOffset = zip.readUInt32LE(cursor + 42);
    const name = zip
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");

    expect(zip.readUInt32LE(localHeaderOffset)).toBe(0x04034b50);
    const localNameLen = zip.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    entries.set(name, zip.subarray(dataStart, dataStart + uncompressedSize));

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function makeTestSilhouettePng(color: {
  r: number;
  g: number;
  b: number;
}): Promise<Buffer> {
  const size = 256;
  const rgba = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = 96;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const inside = Math.hypot(x - center, y - center) <= radius;
      if (inside) {
        rgba[idx] = color.r;
        rgba[idx + 1] = color.g;
        rgba[idx + 2] = color.b;
        rgba[idx + 3] = 255;
      }
    }
  }
  return sharp(rgba, { raw: { width: size, height: size, channels: 4 } })
    .png()
    .toBuffer();
}

describeEmbeddedPostgres(
  "chat channels: Microsoft Teams app package (.zip), /connect identity discovery, and setup completion",
  () => {
    const h = createChatChannelHarness();
    let db!: TestDb;
    beforeAll(async () => {
      db = h.db;
      await db
        .insert(instanceSettings)
        .values({
          singletonKey: "default",
          experimental: {
            enableChatConnectors: true,
            enableMicrosoftTeamsBot: true,
          },
        })
        .onConflictDoUpdate({
          target: instanceSettings.singletonKey,
          set: {
            experimental: {
              enableChatConnectors: true,
              enableMicrosoftTeamsBot: true,
            },
          },
        });
    });

    const { seedCompany, createService, createStorageService, deliverMessage } =
      h;

    const teamsTokenFetch = (async () =>
      new Response(JSON.stringify({ access_token: "teams-access" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;

    it("generates a valid flat .zip package with manifest v1.25, supportsChannelFeatures tier1, 192x192 RGBA color.png, and 32x32 #FFFFFF silhouette outline.png for preset and custom avatars with strict company authz", async () => {
      const companyA = await seedCompany();
      const companyB = await seedCompany();
      const { storage } = createStorageService();
      const presetAvatarPng = await makeTestSilhouettePng({
        r: 37,
        g: 99,
        b: 235,
      });
      const renderTeamsAvatar = vi.fn(async () => presetAvatarPng);

      const { service } = createService(
        new FakeChatSdkRuntime(),
        teamsTokenFetch,
        {
          storage,
          renderTeamsAvatar,
          publicBaseUrl: "https://paperclip.customer.example",
          webhookPublicBaseUrl: "https://paperclip.customer.example",
        },
      );

      const managerId = `manager-${randomUUID()}`;
      const viewerId = `viewer-${randomUUID()}`;
      const outsiderId = `outsider-${randomUUID()}`;
      const now = new Date();
      for (const id of [managerId, viewerId, outsiderId]) {
        await db.insert(authUsers).values({
          id,
          name: id,
          email: `${id}@example.test`,
          createdAt: now,
          updatedAt: now,
        });
      }
      await db.insert(companyMemberships).values([
        {
          companyId: companyA.companyId,
          principalType: "user",
          principalId: managerId,
          status: "active",
          membershipRole: "member",
        },
        {
          companyId: companyA.companyId,
          principalType: "user",
          principalId: viewerId,
          status: "active",
          membershipRole: "member",
        },
        {
          companyId: companyB.companyId,
          principalType: "user",
          principalId: outsiderId,
          status: "active",
          membershipRole: "owner",
        },
      ]);
      await db.insert(principalPermissionGrants).values([
        {
          companyId: companyA.companyId,
          principalType: "user",
          principalId: managerId,
          permissionKey: "tools:manage_connections",
        },
        {
          companyId: companyB.companyId,
          principalType: "user",
          principalId: outsiderId,
          permissionKey: "tools:manage_connections",
        },
      ]);

      const endpoint = await service.create(
        companyA.companyId,
        {
          provider: "microsoft-teams",
          assignedAgentId: companyA.assignedAgentId,
        },
        managerId,
      );

      const managerApp = routesApp(db, companyA.companyId, service, managerId);
      const viewerApp = routesApp(db, companyA.companyId, service, viewerId);
      const outsiderApp = routesApp(db, companyB.companyId, service, outsiderId);

      // Draft endpoint without verified credentials cannot build a package yet.
      await request(managerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .expect(409);

      // Permission and company boundary enforcement.
      await request(viewerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .expect(403);
      await request(outsiderApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .expect(404);

      const clientId = `11111111-2222-4333-8444-${randomUUID().slice(-12)}`;
      const tenantId = `22222222-3333-4444-8555-${randomUUID().slice(-12)}`;
      await service.configure(
        endpoint.id,
        {
          action: "configure",
          credentials: {
            clientId,
            tenantId,
            clientSecret: "teams-real-secret-value",
          },
        },
        managerId,
      );

      await request(managerApp)
        .patch(`/api/chat-endpoints/${endpoint.id}`)
        .send({
          teamsApp: {
            shortName: "Release Bot",
            fullName: "Release Bot (Paperclip)",
            shortDescription: "Coordinate releases in Paperclip.",
            fullDescription:
              "Release Bot links Teams channels and group chats to Paperclip using Teams RSC permissions.",
          },
        })
        .expect(200);

      const zipResponse = await request(managerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(zipResponse.headers["content-type"]).toContain("application/zip");
      expect(zipResponse.headers["cache-control"]).toBe("no-store");
      expect(zipResponse.headers["content-disposition"]).toContain(
        'filename="release-bot-teams-app.zip"',
      );
      expect(renderTeamsAvatar).toHaveBeenCalledTimes(1);

      const entries = readFlatZipEntries(zipResponse.body as Buffer);
      expect([...entries.keys()].sort()).toEqual([
        "color.png",
        "manifest.json",
        "outline.png",
      ]);

      const manifest = JSON.parse(
        entries.get("manifest.json")!.toString("utf8"),
      );
      expect(manifest).toMatchObject({
        $schema:
          "https://developer.microsoft.com/en-us/json-schemas/teams/v1.25/MicrosoftTeams.schema.json",
        manifestVersion: "1.25",
        supportsChannelFeatures: "tier1",
        id: clientId.toLowerCase(),
        name: {
          short: "Release Bot",
          full: "Release Bot (Paperclip)",
        },
        icons: {
          color: "color.png",
          outline: "outline.png",
        },
        validDomains: ["paperclip.customer.example"],
        webApplicationInfo: {
          id: clientId.toLowerCase(),
          resource: "https://paperclip.ing",
        },
        authorization: {
          permissions: {
            resourceSpecific: [
              { name: "ChannelMessage.Read.Group", type: "Application" },
              { name: "ChatMessage.Read.Chat", type: "Application" },
              { name: "ChannelSettings.Read.Group", type: "Application" },
            ],
          },
        },
      });
      expect(manifest.bots[0]).toMatchObject({
        botId: clientId.toLowerCase(),
        scopes: ["personal", "team", "groupChat"],
        supportsFiles: true,
      });
      expect(
        manifest.bots[0].commandLists[0].commands.map(
          (cmd: { title: string }) => cmd.title,
        ),
      ).toEqual(["/connect", "/status", "/new", "/close"]);

      const colorMeta = await sharp(entries.get("color.png")!).metadata();
      expect(colorMeta.format).toBe("png");
      expect(colorMeta.width).toBe(192);
      expect(colorMeta.height).toBe(192);
      expect(colorMeta.channels).toBe(4);

      const outlineImg = sharp(entries.get("outline.png")!);
      const outlineMeta = await outlineImg.metadata();
      expect(outlineMeta.format).toBe("png");
      expect(outlineMeta.width).toBe(32);
      expect(outlineMeta.height).toBe(32);
      expect(outlineMeta.channels).toBe(4);
      const outlineRaw = await outlineImg.raw().toBuffer();
      // Top-left corner is transparent; center pixel is pure white (#FFFFFF) opaque.
      expect(outlineRaw[3]).toBe(0);
      const centerOffset = (16 * 32 + 16) * 4;
      expect([
        outlineRaw[centerOffset],
        outlineRaw[centerOffset + 1],
        outlineRaw[centerOffset + 2],
      ]).toEqual([255, 255, 255]);
      expect(outlineRaw[centerOffset + 3]).toBeGreaterThan(200);
      for (let px = 0; px < outlineRaw.length; px += 4) {
        if (outlineRaw[px + 3]! > 0) {
          expect(outlineRaw[px]).toBe(255);
          expect(outlineRaw[px + 1]).toBe(255);
          expect(outlineRaw[px + 2]).toBe(255);
        }
      }

      // Now configure a custom opaque uploaded agent avatar in storage and verify
      // both 192x192 color.png and 32x32 white rounded silhouette outline.png.
      const customOpaquePng = await sharp({
        create: {
          width: 400,
          height: 400,
          channels: 3,
          background: { r: 220, g: 38, b: 38 },
        },
      })
        .png()
        .toBuffer();
      const storedCustom = await storage.putFile({
        companyId: companyA.companyId,
        namespace: "avatars/agents",
        originalFilename: "custom.png",
        contentType: "image/png",
        body: customOpaquePng,
      });
      const customAssetId = randomUUID();
      await db.insert(assets).values({
        id: customAssetId,
        companyId: companyA.companyId,
        provider: storedCustom.provider,
        objectKey: storedCustom.objectKey,
        contentType: storedCustom.contentType,
        byteSize: storedCustom.byteSize,
        sha256: storedCustom.sha256,
        originalFilename: storedCustom.originalFilename,
      });
      const nextAppearance = {
        ...resolveAgentAppearance(null, companyA.assignedAgentId),
        customAvatarAssetId: customAssetId,
      };
      await db
        .update(agents)
        .set({ appearance: nextAppearance })
        .where(eq(agents.id, companyA.assignedAgentId));

      const customZipResponse = await request(managerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);

      // Did not need preset Cliptoon pool because custom uploaded avatar was used.
      expect(renderTeamsAvatar).toHaveBeenCalledTimes(1);
      const customEntries = readFlatZipEntries(customZipResponse.body as Buffer);
      const customManifest = JSON.parse(
        customEntries.get("manifest.json")!.toString("utf8"),
      );
      expect(customManifest.version).toBe("1.0.1");

      // Re-downloading without changes keeps the same manifest version.
      const unchangedZipResponse = await request(managerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const unchangedManifest = JSON.parse(
        readFlatZipEntries(unchangedZipResponse.body as Buffer)
          .get("manifest.json")!
          .toString("utf8"),
      );
      expect(unchangedManifest.version).toBe("1.0.1");

      // Updating Teams app details advances the manifest version for custom app updates.
      const updatedTeamsApp = await service.update(
        endpoint.id,
        {
          teamsApp: {
            shortName: "Maya Bot",
            fullName: "Maya Bot (Paperclip)",
            shortDescription: "Updated short description for Teams.",
            fullDescription: "Updated full description for Teams installers.",
          },
        },
        managerId,
      );
      expect(updatedTeamsApp.setup.teamsApp?.version).toBe("1.0.2");

      const bumpedZipResponse = await request(managerApp)
        .get(`/api/chat-endpoints/${endpoint.id}/microsoft-teams/app-package`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const bumpedManifest = JSON.parse(
        readFlatZipEntries(bumpedZipResponse.body as Buffer)
          .get("manifest.json")!
          .toString("utf8"),
      );
      expect(bumpedManifest.version).toBe("1.0.2");

      const packageActivities = await db
        .select({
          action: activityLog.action,
          details: activityLog.details,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyA.companyId),
            eq(activityLog.action, "chat_endpoint.teams_app_package_generated"),
          ),
        );
      expect(packageActivities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            details: expect.objectContaining({
              endpointId: endpoint.id,
              version: "1.0.0",
            }),
          }),
          expect.objectContaining({
            details: expect.objectContaining({
              endpointId: endpoint.id,
              version: "1.0.1",
            }),
          }),
          expect.objectContaining({
            details: expect.objectContaining({
              endpointId: endpoint.id,
              version: "1.0.2",
            }),
          }),
        ]),
      );

      // 1-channel grayscale and 2-channel gray+alpha source images render valid 4-channel RGBA icons.
      const grayscalePng = await sharp(Buffer.alloc(32 * 32, 180), {
        raw: { width: 32, height: 32, channels: 1 },
      })
        .png()
        .toBuffer();
      const grayAlphaBuf = Buffer.alloc(32 * 32 * 2);
      for (let i = 0; i < 32 * 32; i += 1) {
        grayAlphaBuf[i * 2] = 140;
        grayAlphaBuf[i * 2 + 1] = i % 2 === 0 ? 255 : 0;
      }
      const grayAlphaPng = await sharp(grayAlphaBuf, {
        raw: { width: 32, height: 32, channels: 2 },
      })
        .png()
        .toBuffer();
      for (const candidateSource of [grayscalePng, grayAlphaPng]) {
        const colorIcon = await renderMicrosoftTeamsColorIcon(candidateSource);
        const outlineIcon = await renderMicrosoftTeamsOutlineIcon(candidateSource);
        expect(await sharp(colorIcon).metadata()).toMatchObject({
          format: "png",
          width: 192,
          height: 192,
          channels: 4,
        });
        expect(await sharp(outlineIcon).metadata()).toMatchObject({
          format: "png",
          width: 32,
          height: 32,
          channels: 4,
        });
      }

      const customColorRaw = await sharp(customEntries.get("color.png")!)
        .raw()
        .toBuffer();
      const customCenter = (96 * 192 + 96) * 4;
      expect(customColorRaw[customCenter]).toBe(220);
      expect(customColorRaw[customCenter + 1]).toBe(38);
      expect(customColorRaw[customCenter + 2]).toBe(38);

      const customOutlineRaw = await sharp(customEntries.get("outline.png")!)
        .raw()
        .toBuffer();
      // Rounded silhouette leaves corners transparent and center pure #FFFFFF.
      expect(customOutlineRaw[3]).toBe(0);
      expect([
        customOutlineRaw[centerOffset],
        customOutlineRaw[centerOffset + 1],
        customOutlineRaw[centerOffset + 2],
        customOutlineRaw[centerOffset + 3],
      ]).toEqual([255, 255, 255, 255]);
    });

    it("handles Teams /connect as discovery-only in DM and shared channels, links accounts, activates via /finish, and satisfies idleChatHistoryChecks", async () => {
      const fixture = await seedCompany();
      const deferred: Array<() => void | Promise<void>> = [];
      const flushDeferred = async () => {
        while (deferred.length > 0) {
          await deferred.shift()!();
        }
      };
      const { runtime, service } = createService(
        new FakeChatSdkRuntime(),
        teamsTokenFetch,
        {
          publicBaseUrl: "https://paperclip.customer.example",
          webhookPublicBaseUrl: "https://paperclip.customer.example",
          scheduleDeferredWork: (task) => {
            deferred.push(task);
          },
        },
      );

      const memberUserId = `teams-member-${randomUUID()}`;
      const nonmemberUserId = `teams-nonmember-${randomUUID()}`;
      const now = new Date();
      await db.insert(authUsers).values([
        {
          id: memberUserId,
          name: "Alex Rivera",
          email: `${memberUserId}@example.test`,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: nonmemberUserId,
          name: "External Guest",
          email: `${nonmemberUserId}@example.test`,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await db.insert(companyMemberships).values({
        companyId: fixture.companyId,
        principalType: "user",
        principalId: memberUserId,
        status: "active",
        membershipRole: "owner",
      });

      const clientId = `33333333-4444-4555-8666-${randomUUID().slice(-12)}`;
      const tenantId = `44444444-5555-4666-8777-${randomUUID().slice(-12)}`;
      const endpoint = await service.create(
        fixture.companyId,
        {
          provider: "microsoft-teams",
          assignedAgentId: fixture.assignedAgentId,
        },
        memberUserId,
      );
      await service.configure(
        endpoint.id,
        {
          action: "configure",
          credentials: {
            clientId,
            tenantId,
            clientSecret: "teams-connect-secret-value",
          },
        },
        memberUserId,
      );

      // /finish rejects before webhookVerifiedAt and identity link exist.
      await expect(
        service.finishSlackSetup(endpoint.id, memberUserId),
      ).rejects.toMatchObject({ status: 409 });

      const callbacks = runtime.configurations.get(endpoint.id)?.callbacks;
      expect(callbacks?.onMessage).toBeTypeOf("function");

      // 1. Shared channel `@Bot /connect` never leaks a private token URL and never starts a task.
      const baseChannelB64 = Buffer.from("19:channel@thread.tacv2").toString(
        "base64url",
      );
      const serviceUrlB64 = Buffer.from(
        "https://smba.trafficmanager.net/amer/",
      ).toString("base64url");
      const rootChannelThreadB64 = Buffer.from(
        "19:channel@thread.tacv2;messageid=1700000000001",
      ).toString("base64url");
      const channelThread = makeThread({
        id: `teams:${rootChannelThreadB64}:${serviceUrlB64}`,
        channelId: `teams:${baseChannelB64}`,
        isDM: false,
        name: "General",
      });
      const channelAadId = "55555555-6666-4777-8888-999999999991";
      await deliverMessage({
        callbacks: callbacks!,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: channelThread.thread,
        trigger: "mention",
        message: makeMessage({
          id: "teams-channel-connect-1",
          text: "@Maya /connect",
          userId: "29:teams-channel-user",
          userName: "Channel Teammate",
          mentioned: true,
          raw: {
            id: "teams-channel-connect-1",
            type: "message",
            serviceUrl: "https://smba.trafficmanager.net/amer/",
            text: "<at>Maya</at> /connect",
            from: {
              id: "29:teams-channel-user",
              name: "Channel Teammate",
              aadObjectId: channelAadId,
            },
            conversation: {
              id: "19:channel@thread.tacv2;messageid=1700000000001",
              conversationType: "channel",
              tenantId,
            },
            channelData: { tenant: { id: tenantId } },
            entities: [
              {
                type: "mention",
                mentioned: { id: `28:${clientId}`, name: "Maya" },
                text: "<at>Maya</at>",
              },
            ],
          },
        }),
      });
      await flushDeferred();
      await service.processPendingProviderEffects();

      expect(channelThread.post).toHaveBeenCalledTimes(1);
      const channelPostArg = (
        channelThread.post.mock.calls as unknown[][]
      )[0]?.[0];
      const channelNotice = JSON.stringify(channelPostArg);
      expect(channelNotice).toContain(
        "keep your personal confirmation link private",
      );
      expect(channelNotice).not.toContain("token=");

      // 2. 1:1 DM `/connect` mints a private confirmation link, stamps webhookVerifiedAt, and creates zero tasks/deliveries.
      const dmThread = makeThread({
        id: "teams:YToycersonal",
        channelId: "teams:YToycersonal",
        isDM: true,
        name: "Personal Chat",
      });
      const operatorAadId = "66666666-7777-4888-8999-aaaaaaaaaaa1";
      await deliverMessage({
        callbacks: callbacks!,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: dmThread.thread,
        trigger: "direct_message",
        message: makeMessage({
          id: "teams-dm-connect-1",
          text: "/connect",
          userId: "29:teams-dm-operator",
          userName: "Alex Rivera",
          raw: {
            id: "teams-dm-connect-1",
            type: "message",
            serviceUrl: "https://smba.trafficmanager.net/amer/",
            text: "/connect",
            from: {
              id: "29:teams-dm-operator",
              name: "Alex Rivera",
              aadObjectId: operatorAadId,
            },
            conversation: {
              id: "a:1personal-dm-conv",
              conversationType: "personal",
              tenantId,
            },
            channelData: { tenant: { id: tenantId } },
          },
        }),
      });
      await flushDeferred();
      await service.processPendingProviderEffects();

      const endpointRuntime = runtime.get(endpoint.id)!;
      expect(endpointRuntime.recordedMicrosoftTeamsRoutes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            threadId: dmThread.thread.id,
            serviceUrl: "https://smba.trafficmanager.net/amer/",
          }),
        ]),
      );

      expect(dmThread.post).toHaveBeenCalledTimes(1);
      const dmPostArg = (dmThread.post.mock.calls as unknown[][])[0]?.[0];
      const dmNotice =
        typeof dmPostArg === "string"
          ? dmPostArg
          : String(
              (dmPostArg as { markdown?: unknown } | undefined)?.markdown ??
                JSON.stringify(dmPostArg),
            );
      const tokenMatch = /\/chat-identity\/confirm\?token=([^\s"\\]+)/.exec(
        dmNotice,
      );
      expect(tokenMatch?.[1]).toBeTruthy();
      const dmToken = decodeURIComponent(tokenMatch![1]!);

      // Zero tasks and zero message deliveries were created by either /connect command!
      const createdIssues = await db
        .select({ id: issues.id })
        .from(issues)
        .where(eq(issues.companyId, fixture.companyId));
      expect(createdIssues).toEqual([]);
      const createdDeliveries = await db
        .select({ id: chatDeliveries.id })
        .from(chatDeliveries)
        .where(eq(chatDeliveries.endpointId, endpoint.id));
      expect(createdDeliveries).toEqual([]);

      // webhookVerifiedAt is now stamped, and listPrincipals exposes lastConnectAt.
      const afterConnect = await service.get(endpoint.id);
      expect(afterConnect.setup.webhookVerifiedAt).toEqual(expect.any(String));
      const principals = await service.listPrincipals(endpoint.id);
      const operatorPrincipal = principals.find(
        (p) => p.externalDetail === operatorAadId || p.externalLabel === "Alex External",
      );
      expect(operatorPrincipal?.lastConnectAt).toEqual(expect.any(String));

      // Before linking, /finish still rejects with 403 because operator account is not linked yet.
      await expect(
        service.finishSlackSetup(endpoint.id, memberUserId),
      ).rejects.toMatchObject({ status: 403 });

      // Nonmember preview sees selfService: true & canConfirm: false and can request company access.
      const nonmemberPreview = await service.previewIdentityLink(
        dmToken,
        nonmemberUserId,
      );
      expect(nonmemberPreview).toMatchObject({
        selfService: true,
        canConfirm: false,
        provider: "microsoft-teams",
      });
      const accessRequest = await service.requestIdentityAccess(
        dmToken,
        nonmemberUserId,
        "127.0.0.1",
        null,
      );
      expect(accessRequest.status).toBe("pending_approval");

      // Active member confirms the link and receives a post-confirmation DM notice.
      const confirmed = await service.confirmIdentityLink(
        dmToken,
        memberUserId,
        null,
      );
      expect(confirmed).toEqual({ ok: true, endpointId: endpoint.id });
      await flushDeferred();
      await service.processPendingProviderEffects();

      expect(
        endpointRuntime.posts.some((post) =>
          post.text.includes(
            "Your Microsoft Teams account is connected to Paperclip.",
          ),
        ),
      ).toBe(true);

      const storedLink = await db
        .select()
        .from(chatIdentityLinks)
        .where(
          and(
            eq(chatIdentityLinks.endpointId, endpoint.id),
            eq(chatIdentityLinks.paperclipUserId, memberUserId),
          ),
        )
        .then((rows) => rows[0]);
      expect(storedLink?.status).toBe("linked");
      expect(storedLink?.confirmationTokenHash).toBeNull();

      // Finish setup with optional conversation test and persist communicationInstructions.
      const activated = await service.finishSlackSetup(
        endpoint.id,
        memberUserId,
      );
      expect(activated).toMatchObject({
        status: "active",
        setup: {
          step: "complete",
          testSkipped: true,
          webhookVerifiedAt: expect.any(String),
        },
      });
      const [connectionRow] = await db
        .select({ status: toolConnections.status, enabled: toolConnections.enabled })
        .from(toolConnections)
        .where(eq(toolConnections.id, endpoint.connectionId));
      expect(connectionRow).toEqual({ status: "active", enabled: true });

      const updated = await service.update(
        endpoint.id,
        {
          communicationInstructions:
            "Keep Teams updates concise and link every created Paperclip task.",
        },
        memberUserId,
      );
      expect(updated.communicationInstructions).toBe(
        "Keep Teams updates concise and link every created Paperclip task.",
      );

      // On an active endpoint, `/connect` in a disabled channel or disabled group chat does not post or create pending links.
      const [setupChannel] = await db
        .select()
        .from(chatEndpointResources)
        .where(eq(chatEndpointResources.endpointId, endpoint.id));
      expect(setupChannel).toBeTruthy();
      await db
        .update(chatEndpointResources)
        .set({ enabled: false })
        .where(eq(chatEndpointResources.id, setupChannel!.id));

      const disabledRootThreadB64 = Buffer.from(
        "19:channel@thread.tacv2;messageid=1700000000002",
      ).toString("base64url");
      const disabledChannelThread = makeThread({
        id: `teams:${disabledRootThreadB64}:${serviceUrlB64}`,
        channelId: `teams:${baseChannelB64}`,
        isDM: false,
        name: "General",
      });
      await deliverMessage({
        callbacks: callbacks!,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: disabledChannelThread.thread,
        trigger: "mention",
        message: makeMessage({
          id: "teams-disabled-channel-connect-1",
          text: "@Maya /connect",
          userId: "29:disabled-channel-user",
          userName: "Disabled Channel User",
          mentioned: true,
          raw: {
            id: "teams-disabled-channel-connect-1",
            type: "message",
            serviceUrl: "https://smba.trafficmanager.net/amer/",
            text: "<at>Maya</at> /connect",
            from: {
              id: "29:disabled-channel-user",
              name: "Disabled Channel User",
              aadObjectId: "77777777-8888-4999-8aaa-bbbbbbbbbbb2",
            },
            conversation: {
              id: "19:channel@thread.tacv2;messageid=1700000000002",
              conversationType: "channel",
              tenantId,
            },
            channelData: { tenant: { id: tenantId } },
            entities: [
              {
                type: "mention",
                mentioned: { id: `28:${clientId}`, name: "Maya" },
                text: "<at>Maya</at>",
              },
            ],
          },
        }),
      });
      await flushDeferred();
      await service.processPendingProviderEffects();
      expect(disabledChannelThread.post).not.toHaveBeenCalled();

      // Verify idleChatHistoryChecks pass 100% after /connect discovery and setup completion!
      const connectActions = await db
        .select({ id: chatActions.id, kind: chatActions.kind })
        .from(chatActions)
        .where(
          and(
            eq(chatActions.endpointId, endpoint.id),
            eq(chatActions.kind, "teams_connect"),
          ),
        );
      expect(connectActions).toHaveLength(2);

      for (const check of idleChatHistoryChecks) {
        const rows = await db.execute(sql.raw(check.query));
        expect(rows, `idle history check failed for ${check.reason}`).toEqual(
          [],
        );
      }

      // Enable DMs and deliver a real Teams task message (plus confirm bare `connect` is NOT hijacked as `/connect`).
      await service.update(
        endpoint.id,
        { allowDirectMessages: true },
        memberUserId,
      );
      await deliverMessage({
        callbacks: callbacks!,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: dmThread.thread,
        trigger: "direct_message",
        message: makeMessage({
          id: "teams-dm-task-1",
          text: "connect",
          userId: "29:teams-dm-operator",
          userName: "Alex Rivera",
          raw: {
            id: "teams-dm-task-1",
            type: "message",
            serviceUrl: "https://smba.trafficmanager.net/amer/",
            text: "connect",
            from: {
              id: "29:teams-dm-operator",
              name: "Alex Rivera",
              aadObjectId: operatorAadId,
            },
            conversation: {
              id: "a:1personal-dm-conv",
              conversationType: "personal",
              tenantId,
            },
            channelData: { tenant: { id: tenantId } },
          },
        }),
      });
      await service.processPendingDeliveries();
      const [createdConversation] = await db
        .select()
        .from(chatConversations)
        .where(eq(chatConversations.endpointId, endpoint.id));
      expect(createdConversation?.communicationGuidance).toContain(
        "## Communication in Microsoft Teams",
      );
      expect(createdConversation?.communicationGuidance).toContain(
        "Keep Teams updates concise and link every created Paperclip task.",
      );

      const postTaskDeliveries = await db
        .select({ id: chatDeliveries.id, state: chatDeliveries.state })
        .from(chatDeliveries)
        .where(eq(chatDeliveries.endpointId, endpoint.id));
      expect(postTaskDeliveries).toEqual([
        expect.objectContaining({ state: "processed" }),
      ]);
    });

    it("stamps webhookVerifiedAt on authenticated Teams Bot Framework HTTP webhooks and ignores cross-tenant payloads", async () => {
      const fixture = await seedCompany();
      const fakeRuntime = new FakeChatSdkRuntime();
      const { service } = createService(fakeRuntime, teamsTokenFetch);

      const clientId = `77777777-8888-4999-8aaa-${randomUUID().slice(-12)}`;
      const tenantId = `88888888-9999-4aaa-8bbb-${randomUUID().slice(-12)}`;
      const endpoint = await service.create(
        fixture.companyId,
        {
          provider: "microsoft-teams",
          assignedAgentId: fixture.assignedAgentId,
        },
        "owner-user",
      );
      await service.configure(
        endpoint.id,
        {
          action: "configure",
          credentials: {
            clientId,
            tenantId,
            clientSecret: "teams-webhook-secret-value",
          },
        },
        "owner-user",
      );

      const endpointRow = await db
        .select()
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpoint.id))
        .then((rows) => rows[0]!);
      const endpointRuntime = fakeRuntime.get(endpoint.id)! as unknown as {
        acceptsProviderScope?: (payload: unknown) => boolean;
      };
      endpointRuntime.acceptsProviderScope = (payload: unknown) => {
        const record = payload as { channelData?: { tenant?: { id?: string } } };
        return record?.channelData?.tenant?.id === tenantId;
      };

      // Wrong-tenant webhook payload does NOT stamp webhookVerifiedAt.
      await service.handleWebhook(
        endpointRow.publicId,
        "microsoft-teams",
        new Request(
          `https://paperclip.customer.example/api/chat-webhooks/${endpointRow.publicId}/microsoft-teams`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: "wrong-tenant-install",
              type: "installationUpdate",
              action: "add",
              channelData: { tenant: { id: "00000000-1111-4222-8333-444444444444" } },
            }),
          },
        ),
      );
      expect((await service.get(endpoint.id)).setup.webhookVerifiedAt).toBeNull();

      // Authenticated matching-tenant webhook payload stamps webhookVerifiedAt!
      await service.handleWebhook(
        endpointRow.publicId,
        "microsoft-teams",
        new Request(
          `https://paperclip.customer.example/api/chat-webhooks/${endpointRow.publicId}/microsoft-teams`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: "valid-tenant-install",
              type: "installationUpdate",
              action: "add",
              serviceUrl: "https://smba.trafficmanager.net/amer/",
              conversation: {
                id: "19:general@thread.tacv2",
                conversationType: "channel",
                tenantId,
              },
              channelData: {
                tenant: { id: tenantId },
                team: { id: "19:team@thread.tacv2", name: "Engineering" },
                channel: { id: "19:general@thread.tacv2", name: "General" },
              },
            }),
          },
        ),
      );
      expect(
        (await service.get(endpoint.id)).setup.webhookVerifiedAt,
      ).toEqual(expect.any(String));
    });
  },
);
