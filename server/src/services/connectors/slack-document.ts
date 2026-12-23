import { and, eq, sql } from "drizzle-orm";
import type { Attachment } from "chat";
import { chatActions, type Db } from "@paperclipai/db";
import { HttpError, forbidden, tooManyRequests, unprocessable } from "../../errors.js";
import { MAX_ATTACHMENT_BYTES } from "../../attachment-types.js";
import type { SlackTaskAuthority } from "./slack-authority.js";
import {
  object,
  type slackClient,
  type SlackObject,
} from "./slack-client.js";
import {
  extractSlackFileShareChannels,
  extractSlackMessageFiles,
  normalizeSlackFile,
} from "./slack-forwarded-messages.js";
import { slackMessage } from "./slack-message.js";
import {
  assertSlackReadBoundaryAllowed,
  authorizeSlackChannel,
  authorizeSlackWrite,
  recordSlackReadBoundary,
} from "./slack-access.js";

export type SlackBoundaryDb =
  | Db
  | Parameters<Parameters<Db["transaction"]>[0]>[0];

export type SlackForwardedAccessAuthority = Pick<
  SlackTaskAuthority,
  "endpoint" | "issueId" | "conversation" | "principalId" | "slackUserId"
>;

const SLACK_FILE_DENIAL_CODES = new Set([
  "slack_file_not_found",
  "slack_file_deleted",
  "slack_not_visible",
  "slack_cant_find_file",
]);

const SLACK_TRANSIENT_CODES = new Set([
  "slack_rate_limited",
  "slack_transport_uncertain",
  "slack_internal_error",
  "slack_service_unavailable",
  "slack_fatal_error",
  "slack_request_timeout",
]);

export function isSlackTransientLookupError(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (error.status === 429) return true;
  const details = object(error.details);
  const code = typeof details.code === "string" ? details.code : "";
  if (SLACK_TRANSIENT_CODES.has(code)) return true;
  if (code === "slack_http_error") {
    const status = Number(details.status);
    return status === 408 || status === 429 || status >= 500;
  }
  return false;
}

export function isSlackForwardedAttachment(attachment: {
  fetchMetadata?: Record<string, string>;
}): boolean {
  return attachment.fetchMetadata?.kind === "slack_forwarded_file";
}

function forwardedAttachmentType(mimetype?: string): Attachment["type"] {
  if (!mimetype) return "file";
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("video/")) return "video";
  if (mimetype.startsWith("audio/")) return "audio";
  return "file";
}

function isUnexpectedSlackDownloadContentType(
  responseHeader: string | null,
  expectedMimeType?: string,
): boolean {
  const responseType =
    (responseHeader ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const expectedType =
    (expectedMimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const isHtmlResponse =
    responseType === "text/html" ||
    responseType === "application/xhtml+xml";
  const expectsHtml =
    expectedType === "text/html" ||
    expectedType === "application/xhtml+xml";
  if (isHtmlResponse) {
    return !expectsHtml;
  }
  if (
    responseType.startsWith("text/") &&
    expectedType !== "" &&
    !expectedType.startsWith("text/") &&
    expectedType !== "application/octet-stream" &&
    expectedType !== "application/json" &&
    expectedType !== "application/xml" &&
    expectedType !== "application/javascript" &&
    expectedType !== "application/x-javascript" &&
    expectedType !== "image/svg+xml" &&
    !expectedType.endsWith("+xml") &&
    !expectedType.endsWith("+json")
  ) {
    return true;
  }
  return false;
}

async function resolveVerifiedSlackForwardedFile(
  authority: SlackForwardedAccessAuthority,
  api: ReturnType<typeof slackClient>,
  input: {
    fileId: string;
    destinationChannel: string;
    file?: SlackObject;
  },
): Promise<{
  file: SlackObject;
  authorizedSourceChannel: SlackObject | null;
}> {
  let file = input.file;
  if (!file) {
    try {
      file = object((await api("files.info", { file: input.fileId })).file);
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 422 &&
        SLACK_FILE_DENIAL_CODES.has(String(object(error.details).code))
      ) {
        throw forbidden("Forwarded Slack file is not accessible", {
          code: "slack_file_not_accessible",
        });
      }
      throw error;
    }
  }
  if (file.id !== input.fileId) {
    throw forbidden("Slack did not verify the requested document", {
      code: "slack_document_unverified",
    });
  }
  const destinations = extractSlackFileShareChannels(file);
  if (destinations.includes(input.destinationChannel)) {
    return { file, authorizedSourceChannel: null };
  }
  let authorizedSourceChannel: SlackObject | null = null;
  let dmBoundaryError: HttpError | null = null;
  for (const destChannel of destinations) {
    try {
      const sourceChannel = await authorizeSlackChannel(
        authority,
        api,
        destChannel,
      );
      assertSlackReadBoundaryAllowed(authority, sourceChannel);
      authorizedSourceChannel = sourceChannel;
      break;
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        if (error.message.includes("in a DM")) {
          dmBoundaryError = error;
        }
        continue;
      }
      throw error;
    }
  }
  if (!authorizedSourceChannel) {
    throw (
      dmBoundaryError ??
      forbidden(
        "Forwarded document is not accessible to the linked requester in any shared channel",
        { code: "slack_forwarded_document_not_accessible" },
      )
    );
  }
  return { file, authorizedSourceChannel };
}

/**
 * Single authorization owner for reading a Slack file referenced from a
 * forwarded message attachment. Verifies `files.info`, short-circuits when the
 * file is shared into `destinationChannel`, and otherwise authorizes a shared
 * source channel via `authorizeSlackChannel` + `recordSlackReadBoundary`.
 */
export async function verifySlackForwardedFileAccess(
  db: SlackBoundaryDb,
  authority: SlackForwardedAccessAuthority,
  api: ReturnType<typeof slackClient>,
  input: {
    fileId: string;
    destinationChannel: string;
    file?: SlackObject;
  },
): Promise<SlackObject> {
  const { file, authorizedSourceChannel } =
    await resolveVerifiedSlackForwardedFile(authority, api, input);
  if (authorizedSourceChannel) {
    await recordSlackReadBoundary(db, authority, authorizedSourceChannel);
  }
  return file;
}

async function downloadVerifiedSlackFile(
  url: string,
  botToken: string,
  fetchImpl: typeof fetch,
  expectedMimeType?: string,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${botToken}` },
    });
  } catch {
    throw unprocessable("Slack file download did not complete", {
      code: "slack_transport_uncertain",
    });
  }
  if (response.status === 429) {
    await response.body?.cancel();
    throw tooManyRequests("Slack file download rate limited", {
      code: "slack_rate_limited",
    });
  }
  if (response.status === 408 || response.status >= 500) {
    await response.body?.cancel();
    throw unprocessable("Slack file download failed", {
      code: "slack_http_error",
      status: response.status,
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw forbidden("Slack file content is unavailable", {
      code: "slack_file_content_unavailable",
    });
  }
  if (
    isUnexpectedSlackDownloadContentType(
      response.headers.get("content-type"),
      expectedMimeType,
    )
  ) {
    await response.body?.cancel();
    throw forbidden(
      "Slack returned an unexpected content type instead of file content",
      { code: "slack_file_unexpected_content_type" },
    );
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return Buffer.alloc(0);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_ATTACHMENT_BYTES) {
        throw unprocessable("Slack file exceeds attachment size limit", {
          code: "slack_file_size_limit_exceeded",
        });
      }
      chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unprocessable("Slack file download interrupted", {
      code: "slack_transport_uncertain",
    });
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function prepareSlackForwardedAttachment(input: {
  db: SlackBoundaryDb;
  attachment: Attachment;
  resolveContext: () => Promise<{
    authority: SlackForwardedAccessAuthority;
    api: ReturnType<typeof slackClient>;
    botToken: string;
    destinationChannel: string;
  }>;
  fetchImpl: typeof fetch;
}): Promise<{
  attachment: Attachment;
  commitBoundary: (db?: SlackBoundaryDb) => Promise<void>;
}> {
  const fileId = input.attachment.fetchMetadata?.fileId;
  if (!fileId || !/^[A-Za-z0-9]+$/.test(fileId)) {
    throw forbidden("Forwarded Slack file is missing a verifiable file ID", {
      code: "slack_file_id_invalid",
    });
  }
  const context = await input.resolveContext();
  const { file: rawVerified, authorizedSourceChannel } =
    await resolveVerifiedSlackForwardedFile(context.authority, context.api, {
      fileId,
      destinationChannel: context.destinationChannel,
    });
  const verified = normalizeSlackFile(rawVerified);
  if (!verified || verified.id !== fileId) {
    throw forbidden("Slack did not verify the forwarded file metadata", {
      code: "slack_file_metadata_unverified",
    });
  }
  const downloadUrl = verified.url_private_download ?? verified.url_private;
  if (!downloadUrl) {
    throw forbidden("Slack did not provide a verifiable file download URL", {
      code: "slack_file_download_url_missing",
    });
  }
  return {
    attachment: {
      type: forwardedAttachmentType(verified.mimetype),
      name: verified.name ?? verified.title ?? verified.id,
      mimeType: verified.mimetype,
      size: verified.size,
      width: verified.original_w,
      height: verified.original_h,
      fetchMetadata: input.attachment.fetchMetadata,
      fetchData: () =>
        downloadVerifiedSlackFile(
          downloadUrl,
          context.botToken,
          input.fetchImpl,
          verified.mimetype,
        ),
    },
    commitBoundary: async (targetDb = input.db) => {
      if (authorizedSourceChannel) {
        await recordSlackReadBoundary(
          targetDb,
          context.authority,
          authorizedSourceChannel,
        );
      }
    },
  };
}

export async function authorizeSlackDocument(
  db: Db,
  authority: SlackTaskAuthority,
  api: ReturnType<typeof slackClient>,
  args: SlackObject,
  write: boolean,
) {
  const [created] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "slack_tool_write"),
        eq(chatActions.status, "processed"),
        sql`${chatActions.payload}->'binding'->>'issueId' = ${authority.issueId}`,
        sql`${chatActions.payload}->>'userId' = ${authority.userId}`,
        sql`${chatActions.payload}->'args'->>'channel' = ${args.channel}`,
        sql`(${chatActions.result}->>'canvasId' = ${args.file} or ${chatActions.result}->>'listId' = ${args.file})`,
      ),
    );
  let linkedTopLevel = false;
  if (!created) {
    if (!args.ts)
      throw forbidden("Supply the message that links this document", {
        code: "slack_document_message_required",
      });
    const message = await slackMessage(api, args);
    const topLevelFiles = message
      ? extractSlackMessageFiles(message, { includeForwarded: false })
      : [];
    linkedTopLevel = topLevelFiles.some((file) => file.id === args.file);
    const linkedForwarded =
      !linkedTopLevel && !write && message
        ? extractSlackMessageFiles(message, { includeForwarded: true }).some(
            (file) => file.id === args.file,
          )
        : false;
    if (!message || (!linkedTopLevel && !linkedForwarded))
      throw forbidden("Document must be linked from the authorized message", {
        code: "slack_document_not_linked",
      });
  }
  const file = object((await api("files.info", { file: args.file })).file);
  if (file.id !== args.file)
    throw forbidden("Slack did not verify the requested document", {
      code: "slack_document_unverified",
    });
  if (!write && !created && !linkedTopLevel) {
    await verifySlackForwardedFileAccess(db, authority, api, {
      fileId: String(args.file),
      destinationChannel: String(args.channel),
      file,
    });
  }
  if (write) {
    const [privateSource] = await db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, authority.endpoint.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "slack_private_source"),
          sql`${chatActions.payload}->>'issueId' = ${authority.issueId}`,
        ),
      )
      .limit(1);
    if (privateSource)
      throw forbidden(
        "Slack does not expose a complete document sharing audience. Deliver private research as a message or upload in its source channel or your DM instead.",
        { code: "slack_private_research_boundary" },
      );
    const shares = object(file.shares);
    const destinations = [
      ...Object.keys(object(shares.public)),
      ...Object.keys(object(shares.private)),
    ];
    if (!created && !destinations.includes(String(args.channel)))
      throw forbidden("Slack did not provide verifiable document destinations", {
        code: "slack_document_destinations_unverified",
      });
    for (const channel of destinations)
      await authorizeSlackWrite(db, authority, api, channel);
  }
  return file;
}
