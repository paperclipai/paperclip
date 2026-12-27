import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { agents, assets, chatEndpoints, toolConnections, type Db } from "@paperclipai/db";
import {
  buildMicrosoftTeamsAppManifest,
  bumpMicrosoftTeamsAppVersion,
  compareMicrosoftTeamsAppVersions,
  defaultMicrosoftTeamsAppConfiguration,
  microsoftTeamsCredentialIdSchema,
  resolveAgentAppearance,
  type ChatEndpointSetupState,
  type ChatEndpointStatus,
  type MicrosoftTeamsAppConfiguration,
  type MicrosoftTeamsAppManifest,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../../../errors.js";
import type { StorageService } from "../../../storage/types.js";
import { logActivity } from "../../activity-log.js";
import { createAgentAvatarPool } from "../../agent-avatar-pool.js";
import type { AgentAvatarRequest } from "../../agent-avatars.js";
import type { chatCredentialMutationLease } from "../../chat-credential-mutation-lease.js";
import type { ConnectionManagementContext } from "../../connection-management.js";

const MAX_CUSTOM_AVATAR_OBJECT_BYTES = 8 * 1024 * 1024;
const TEAMS_COLOR_ICON_PX = 192;
const TEAMS_OUTLINE_ICON_PX = 32;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Microsoft Teams requires manifest.json, color.png, and outline.png directly
 * at the root of the .zip archive with no wrapper directory.
 */
export function createFlatZipArchive(
  files: ReadonlyArray<{ name: string; data: Buffer }>,
): Buffer {
  // Deterministic 2026-01-01 00:00:00 DOS timestamp for stable archive bytes.
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const file of files) {
    if (!file.name || file.name.includes("/") || file.name.includes("\\")) {
      throw new Error(`Teams app package entry must sit at archive root: ${file.name}`);
    }
    const nameBytes = Buffer.from(file.name, "utf8");
    const checksum = crc32(file.data);
    const size = file.data.length;

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    localParts.push(localHeader, file.data);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    nameBytes.copy(centralHeader, 46);
    centralParts.push(centralHeader);

    localOffset += localHeader.length + size;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(0, 4);
  endOfCentralDirectory.writeUInt16LE(0, 6);
  endOfCentralDirectory.writeUInt16LE(files.length, 8);
  endOfCentralDirectory.writeUInt16LE(files.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(localOffset, 16);
  endOfCentralDirectory.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

async function readStreamBounded(
  stream: Readable,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      stream.destroy();
      return null;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function renderMicrosoftTeamsColorIcon(
  sourceBytes: Buffer,
): Promise<Buffer> {
  const rgba = await sharp(sourceBytes)
    .rotate()
    .toColourspace("srgb")
    .ensureAlpha()
    .resize(TEAMS_COLOR_ICON_PX, TEAMS_COLOR_ICON_PX, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .raw()
    .toBuffer();
  return sharp(rgba, {
    raw: {
      width: TEAMS_COLOR_ICON_PX,
      height: TEAMS_COLOR_ICON_PX,
      channels: 4,
    },
  })
    .png({ palette: false })
    .toBuffer();
}

function roundedSquareCoverage(
  x: number,
  y: number,
  size: number,
  radius: number,
): number {
  const px = x + 0.5;
  const py = y + 0.5;
  const innerMin = radius;
  const innerMax = size - radius;
  const dx = px < innerMin ? innerMin - px : px > innerMax ? px - innerMax : 0;
  const dy = py < innerMin ? innerMin - py : py > innerMax ? py - innerMax : 0;
  const distance = Math.hypot(dx, dy);
  if (distance <= radius - 0.5) return 1;
  if (distance >= radius + 0.5) return 0;
  return radius + 0.5 - distance;
}

/**
 * Teams requires outline.png to be an exact 32x32 monochrome white (#FFFFFF)
 * icon on a transparent background. Preserve the exact alpha channel of
 * transparent avatars (including Cliptoon silhouettes), and apply a subtle
 * rounded badge silhouette when an uploaded custom image is 100% opaque so the
 * outline icon always retains transparent corners and RGBA encoding.
 */
export async function renderMicrosoftTeamsOutlineIcon(
  sourceBytes: Buffer,
): Promise<Buffer> {
  const alpha = await sharp(sourceBytes)
    .rotate()
    .toColourspace("srgb")
    .ensureAlpha()
    .resize(TEAMS_OUTLINE_ICON_PX, TEAMS_OUTLINE_ICON_PX, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .extractChannel("alpha")
    .raw()
    .toBuffer();

  let hasTransparency = false;
  for (let i = 0; i < alpha.length; i += 1) {
    if (alpha[i]! < 255) {
      hasTransparency = true;
      break;
    }
  }

  const rgba = Buffer.alloc(TEAMS_OUTLINE_ICON_PX * TEAMS_OUTLINE_ICON_PX * 4);
  for (let y = 0; y < TEAMS_OUTLINE_ICON_PX; y += 1) {
    for (let x = 0; x < TEAMS_OUTLINE_ICON_PX; x += 1) {
      const idx = y * TEAMS_OUTLINE_ICON_PX + x;
      const offset = idx * 4;
      const rawAlpha = alpha[idx]!;
      const maskedAlpha = hasTransparency
        ? rawAlpha
        : Math.round(
            rawAlpha * roundedSquareCoverage(x, y, TEAMS_OUTLINE_ICON_PX, 6),
          );
      rgba[offset] = 255;
      rgba[offset + 1] = 255;
      rgba[offset + 2] = 255;
      rgba[offset + 3] = maskedAlpha;
    }
  }

  return sharp(rgba, {
    raw: {
      width: TEAMS_OUTLINE_ICON_PX,
      height: TEAMS_OUTLINE_ICON_PX,
      channels: 4,
    },
  })
    .png({ palette: false })
    .toBuffer();
}

function packageFilenameSlug(shortName: string, agentName: string): string {
  const candidate = (shortName || agentName || "paperclip")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${candidate || "paperclip"}-teams-app.zip`;
}

export function resolveUpdatedMicrosoftTeamsSetup(input: {
  currentSetup: ChatEndpointSetupState;
  currentStatus: ChatEndpointStatus;
  assignedAgentName?: string | null;
  nextTeamsApp: MicrosoftTeamsAppConfiguration;
}): ChatEndpointSetupState {
  const prevTeamsApp =
    input.currentSetup.teamsApp ??
    defaultMicrosoftTeamsAppConfiguration(input.assignedAgentName ?? "");
  const prevVersion =
    input.currentSetup.teamsAppPackage?.version ??
    prevTeamsApp.version ??
    "1.0.0";
  const metadataChanged =
    input.nextTeamsApp.shortName !== prevTeamsApp.shortName ||
    input.nextTeamsApp.fullName !== prevTeamsApp.fullName ||
    input.nextTeamsApp.shortDescription !== prevTeamsApp.shortDescription ||
    input.nextTeamsApp.fullDescription !== prevTeamsApp.fullDescription;
  const explicitHigherVersion =
    input.nextTeamsApp.version &&
    compareMicrosoftTeamsAppVersions(input.nextTeamsApp.version, prevVersion) > 0
      ? input.nextTeamsApp.version
      : null;
  const shouldAdvanceVersion =
    metadataChanged &&
    !explicitHigherVersion &&
    Boolean(
      input.currentSetup.teamsAppPackage || input.currentStatus === "active",
    );
  const nextVersion =
    explicitHigherVersion ??
    (shouldAdvanceVersion
      ? bumpMicrosoftTeamsAppVersion(
          compareMicrosoftTeamsAppVersions(prevTeamsApp.version, prevVersion) > 0
            ? prevTeamsApp.version
            : prevVersion,
        )
      : (input.nextTeamsApp.version ?? prevTeamsApp.version ?? prevVersion));
  return {
    ...input.currentSetup,
    teamsApp: {
      ...input.nextTeamsApp,
      version: nextVersion,
    },
  };
}

type CredentialMutationLeaseGuard = Parameters<
  Parameters<ReturnType<typeof chatCredentialMutationLease>>[1]
>[0];

export type MicrosoftTeamsAppPackageOptions = {
  getWebhookPublicBaseUrl: () => string | null;
  withCredentialMutationLease?: ReturnType<typeof chatCredentialMutationLease>;
  storage?: StorageService;
  renderAvatar?: (request: AgentAvatarRequest) => Promise<Buffer>;
};

export function createMicrosoftTeamsAppPackageService(
  db: Db,
  options: MicrosoftTeamsAppPackageOptions,
) {
  let avatarPool: ReturnType<typeof createAgentAvatarPool> | undefined;
  const renderPresetAvatar = (request: AgentAvatarRequest) =>
    (options.renderAvatar ?? (avatarPool ??= createAgentAvatarPool()).render)(
      request,
    );

  async function resolveAgentSourceAvatar(input: {
    companyId: string;
    agentId: string;
    agentAppearance: unknown;
  }): Promise<Buffer> {
    const fullAppearance = resolveAgentAppearance(
      input.agentAppearance,
      input.agentId,
    );
    if (fullAppearance.customAvatarAssetId && options.storage) {
      const [asset] = await db
        .select({
          objectKey: assets.objectKey,
          byteSize: assets.byteSize,
        })
        .from(assets)
        .where(
          and(
            eq(assets.id, fullAppearance.customAvatarAssetId),
            eq(assets.companyId, input.companyId),
          ),
        )
        .limit(1);
      if (asset && asset.byteSize <= MAX_CUSTOM_AVATAR_OBJECT_BYTES) {
        try {
          const stored = await options.storage.getObject(
            input.companyId,
            asset.objectKey,
          );
          const customBytes = await readStreamBounded(
            stored.stream,
            MAX_CUSTOM_AVATAR_OBJECT_BYTES,
          );
          if (customBytes && customBytes.length > 0) {
            await sharp(customBytes).metadata();
            return customBytes;
          }
        } catch {
          // Fall back cleanly to the agent's Cliptoon preset if the custom asset object is unavailable.
        }
      }
    }

    const presetAppearance = { ...fullAppearance };
    delete presetAppearance.customAvatarAssetId;
    return renderPresetAvatar({
      appearance: presetAppearance,
      size: 256,
      scale: 1,
      pose: "rest",
      muted: false,
      background: "transparent",
      view: "front",
    });
  }

  async function buildMicrosoftTeamsAppPackage(
    endpointId: string,
    actorUserId?: string | null,
    managementContext?: ConnectionManagementContext,
  ): Promise<{
    zip: Buffer;
    filename: string;
    manifest: MicrosoftTeamsAppManifest;
  }> {
    await managementContext?.reauthorize();
    const [row] = await db
      .select({
        endpoint: chatEndpoints,
        connectionStatus: toolConnections.status,
        agentId: agents.id,
        agentName: agents.name,
        agentAppearance: agents.appearance,
      })
      .from(chatEndpoints)
      .innerJoin(
        toolConnections,
        and(
          eq(toolConnections.id, chatEndpoints.connectionId),
          eq(toolConnections.companyId, chatEndpoints.companyId),
        ),
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, chatEndpoints.assignedAgentId),
          eq(agents.companyId, chatEndpoints.companyId),
        ),
      )
      .where(eq(chatEndpoints.id, endpointId))
      .limit(1);

    if (
      !row ||
      row.endpoint.status === "archived" ||
      row.connectionStatus === "archived"
    ) {
      throw notFound("Chat endpoint not found");
    }
    if (row.endpoint.provider !== "microsoft-teams") {
      throw unprocessable(
        "Teams app packages are only available for Microsoft Teams connections",
      );
    }

    const parsedClientId = microsoftTeamsCredentialIdSchema.safeParse(
      row.endpoint.botExternalId ?? "",
    );
    if (!parsedClientId.success || !row.endpoint.providerAccountId) {
      throw conflict(
        "Verify your Microsoft Entra and Azure Bot credentials before downloading the Teams app package",
        { code: "chat_teams_credentials_required" },
      );
    }

    const publicBaseUrl = options.getWebhookPublicBaseUrl();
    const messagingEndpoint = publicBaseUrl
      ? `${publicBaseUrl}/api/chat-webhooks/${row.endpoint.publicId}/microsoft-teams`
      : null;
    const sourceAvatar = await resolveAgentSourceAvatar({
      companyId: row.endpoint.companyId,
      agentId: row.agentId,
      agentAppearance: row.agentAppearance,
    });
    const [colorPng, outlinePng] = await Promise.all([
      renderMicrosoftTeamsColorIcon(sourceAvatar),
      renderMicrosoftTeamsOutlineIcon(sourceAvatar),
    ]);

    const runWithLease = async <T>(
      work: (credentialLease?: CredentialMutationLeaseGuard) => Promise<T>,
    ): Promise<T> =>
      options.withCredentialMutationLease
        ? options.withCredentialMutationLease(row.endpoint, (lease) =>
            work(lease),
          )
        : work();

    const manifest = await runWithLease(async (credentialLease) => {
      await managementContext?.reauthorize();
      return db.transaction(async (tx) => {
        await credentialLease?.assertOwned(tx);
        const [lockedEndpoint] = await tx
          .select()
          .from(chatEndpoints)
          .where(eq(chatEndpoints.id, endpointId))
          .for("update");
        if (!lockedEndpoint || lockedEndpoint.status === "archived") {
          throw notFound("Chat endpoint not found");
        }

        const currentTeamsApp =
          lockedEndpoint.setup.teamsApp ??
          defaultMicrosoftTeamsAppConfiguration(row.agentName);
        const baseManifest = buildMicrosoftTeamsAppManifest({
          clientId: parsedClientId.data,
          app: currentTeamsApp,
          agentName: row.agentName,
          messagingEndpoint,
          version: "1.0.0",
        });
        const contentHash = createHash("sha256")
          .update(JSON.stringify({ ...baseManifest, version: undefined }))
          .update(colorPng)
          .update(outlinePng)
          .digest("hex");

        const prevPackage = lockedEndpoint.setup.teamsAppPackage;
        const configuredVersion = currentTeamsApp.version?.trim() || "1.0.0";
        let resolvedVersion = configuredVersion;
        if (prevPackage) {
          if (prevPackage.contentHash === contentHash) {
            resolvedVersion =
              compareMicrosoftTeamsAppVersions(
                configuredVersion,
                prevPackage.version,
              ) > 0
                ? configuredVersion
                : prevPackage.version;
          } else if (
            compareMicrosoftTeamsAppVersions(
              configuredVersion,
              prevPackage.version,
            ) > 0
          ) {
            resolvedVersion = configuredVersion;
          } else {
            resolvedVersion = bumpMicrosoftTeamsAppVersion(prevPackage.version);
          }
        }

        const nextManifest = buildMicrosoftTeamsAppManifest({
          clientId: parsedClientId.data,
          app: { ...currentTeamsApp, version: resolvedVersion },
          agentName: row.agentName,
          messagingEndpoint,
          version: resolvedVersion,
        });

        if (
          !prevPackage ||
          prevPackage.contentHash !== contentHash ||
          prevPackage.version !== resolvedVersion ||
          currentTeamsApp.version !== resolvedVersion
        ) {
          await tx
            .update(chatEndpoints)
            .set({
              setup: {
                ...lockedEndpoint.setup,
                teamsApp: {
                  ...currentTeamsApp,
                  version: resolvedVersion,
                },
                teamsAppPackage: {
                  version: resolvedVersion,
                  contentHash,
                },
              },
              updatedAt: new Date(),
            })
            .where(eq(chatEndpoints.id, endpointId));
          await logActivity(tx as unknown as Db, {
            companyId: lockedEndpoint.companyId,
            ...(managementContext?.audit ?? {
              actorType: "user" as const,
              actorId: actorUserId ?? "board",
            }),
            action: "chat_endpoint.teams_app_package_generated",
            entityType: "tool_connection",
            entityId: lockedEndpoint.connectionId,
            details: {
              endpointId,
              version: resolvedVersion,
              previousVersion: prevPackage?.version ?? null,
            },
          });
        }

        await credentialLease?.assertOwned(tx);
        return nextManifest;
      });
    });

    const manifestBytes = Buffer.from(
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    const zip = createFlatZipArchive([
      { name: "manifest.json", data: manifestBytes },
      { name: "color.png", data: colorPng },
      { name: "outline.png", data: outlinePng },
    ]);

    return {
      zip,
      filename: packageFilenameSlug(manifest.name.short, row.agentName),
      manifest,
    };
  }

  return {
    buildMicrosoftTeamsAppPackage,
    close: async () => {
      await avatarPool?.close();
    },
  };
}
