import { openAsBlob } from "node:fs";
import { extname } from "node:path";
import type {
  CompanyRecordDetail,
  UploadRecordAttachmentResponse,
} from "@paperclipai/shared";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApiMultipart } from "./paperclip-api-loopback.js";
import {
  attachRecordFileToolInput,
  RECORD_TOOL_MIME_BY_EXT,
  recordApiPath,
} from "./record-tools-schemas.js";
import type {
  RecordToolFileReaderInput,
  RecordToolLoadedFile,
  RecordToolStreamedFile,
} from "./record-tools.js";

const RECORD_ATTACHMENT_UPLOAD_TIMEOUT_MS = 10 * 60_000;

export interface AttachRecordFileDeps {
  apiUrl: string;
  token: string;
  companyId: string;
  runId?: string | null;
  companyPrefix?: string | null;
  arguments: unknown;
  fetcher: typeof fetch;
  readFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolLoadedFile>;
  openFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolStreamedFile>;
  resolveRecordId: (recordRef: string, databaseRef: string | undefined, includeArchived: boolean) => Promise<string>;
  formatRecordDetail: (detail: CompanyRecordDetail, companyPrefix?: string | null) => unknown;
}

export async function attachRecordFile(deps: AttachRecordFileDeps) {
  const parsed = attachRecordFileToolInput.parse(deps.arguments ?? {});
  if (Boolean(parsed.path) === Boolean(parsed.artifactId)) {
    throw badRequest("Specify exactly one of path (workspace file) or artifactId (existing company artifact).", {
      code: "invalid_attach_record_file_source",
    });
  }
  if (!deps.openFile && !deps.readFile) {
    throw badRequest("File uploads are not available in this execution environment.", {
      code: "record_file_upload_unavailable",
    });
  }
  const sourceRef: RecordToolFileReaderInput = {
    ...(parsed.path ? { path: parsed.path } : {}),
    ...(parsed.artifactId ? { artifactId: parsed.artifactId } : {}),
  };

  let cleanup: (() => Promise<void>) | undefined;
  try {
    const recordId = await deps.resolveRecordId(parsed.record, parsed.database, false);
    let filename: string;
    let sourceContentType: string | undefined;
    let fileBlob: Blob;
    let spoolLeaseToken: string | undefined;

    if (deps.openFile) {
      const streamed = await deps.openFile(sourceRef);
      cleanup = streamed.cleanup;
      filename = streamed.filename;
      sourceContentType = streamed.contentType;
      spoolLeaseToken = streamed.spoolLeaseToken;
      const ext = extname(filename).toLowerCase();
      const contentType =
        parsed.contentType ||
        (sourceContentType && sourceContentType !== "application/octet-stream" ? sourceContentType : undefined) ||
        RECORD_TOOL_MIME_BY_EXT[ext] ||
        "application/octet-stream";
      fileBlob = await openAsBlob(streamed.filePath, { type: contentType });
    } else {
      const loaded = await deps.readFile!(sourceRef);
      filename = loaded.filename;
      sourceContentType = loaded.contentType;
      const ext = extname(filename).toLowerCase();
      const contentType =
        parsed.contentType ||
        (sourceContentType && sourceContentType !== "application/octet-stream" ? sourceContentType : undefined) ||
        RECORD_TOOL_MIME_BY_EXT[ext] ||
        "application/octet-stream";
      fileBlob = new Blob([new Uint8Array(loaded.bytes)], { type: contentType });
    }

    const form = new FormData();
    if (parsed.column) form.set("column", parsed.column);
    if (parsed.metadata !== undefined) {
      form.set("metadata", JSON.stringify(parsed.metadata));
    }
    if (parsed.expectedGeneration !== undefined) {
      form.set("expectedGeneration", String(parsed.expectedGeneration));
    }
    form.set("file", fileBlob, filename);

    const headers: Record<string, string> = {};
    if (deps.runId) headers["X-Paperclip-Run-Id"] = deps.runId;
    if (spoolLeaseToken) headers["X-Paperclip-Spool-Lease"] = spoolLeaseToken;

    const response = await fetchPaperclipApiMultipart({
      apiUrl: deps.apiUrl,
      token: deps.token,
      path: recordApiPath(deps.companyId, recordId, "/attachments"),
      form,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      timeoutMs: RECORD_ATTACHMENT_UPLOAD_TIMEOUT_MS,
      fetcher: deps.fetcher,
    });
    const result = (await response.json().catch(() => ({}))) as UploadRecordAttachmentResponse & {
      error?: string;
      code?: string;
    };
    if (!response.ok) {
      throw new HttpError(
        response.status,
        typeof result?.error === "string" ? result.error : `Record file upload failed (${response.status})`,
        typeof result?.code === "string" ? { code: result.code } : undefined,
      );
    }
    return {
      attachment: result.attachment,
      record: deps.formatRecordDetail(result.record, deps.companyPrefix),
    };
  } finally {
    await cleanup?.().catch(() => undefined);
  }
}
