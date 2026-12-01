import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Db } from "@paperclipai/db";
import { authUsers } from "@paperclipai/db";
import { eq } from "drizzle-orm";

const execFileAsync = promisify(execFile);

/**
 * Feedback from the sidebar's Send feedback dialog. Every submission is saved
 * under the feedback folder first, then filed as an issue in Linear. If Linear
 * isn't reachable (no key, network, API error) the submission stays saved and
 * is filed with the next one that goes through.
 *
 * The Linear key is read at runtime and never logged or returned:
 *   PAPERCLIP_FEEDBACK_LINEAR_API_KEY, else (macOS) the login Keychain item
 *   with service "paperclip-feedback-linear".
 * Target defaults to the Veto workspace's Bugs project (team WIN); override
 * with PAPERCLIP_FEEDBACK_LINEAR_TEAM_ID / PAPERCLIP_FEEDBACK_LINEAR_PROJECT_ID.
 */

const LINEAR_GRAPHQL = "https://api.linear.app/graphql";
const DEFAULT_TEAM_ID = "759252c0-0fa0-4b36-8634-0df9155f6be0"; // Legacy Work (WIN)
const DEFAULT_PROJECT_ID = "5bcba62c-0efd-4369-bf2c-9c7135d81eb9"; // Bugs (P-WIN-11)
const KEYCHAIN_SERVICE = "paperclip-feedback-linear";
const KEY_CACHE_MS = 5 * 60 * 1000;

export interface FeedbackAttachment {
  name: string;
  contentType: string;
  dataBase64: string;
}

export interface FeedbackInput {
  body: string;
  pageUrl: string;
  pageTitle?: string;
  userAgent?: string;
  viewport?: string;
  attachments: FeedbackAttachment[];
  userId: string;
}

export type FeedbackResult =
  | { status: "filed"; id: string; identifier: string; url: string }
  | { status: "saved"; id: string; message: string };

interface StoredFeedback {
  id: string;
  createdAt: string;
  body: string;
  pageUrl: string;
  pageTitle?: string;
  userAgent?: string;
  viewport?: string;
  reporter?: string;
  files: { name: string; contentType: string; file: string }[];
  linear?: { identifier: string; url: string; filedAt: string };
  lastError?: string;
}

function feedbackDir() {
  return process.env.PAPERCLIP_FEEDBACK_DIR?.trim()
    || path.join(os.homedir(), ".paperclip", "feedback");
}

function safeName(name: string) {
  return name.replace(/[^\w.-]+/g, "_").slice(0, 120) || "file";
}

let cachedKey: { value: string | null; at: number } | null = null;

async function linearKey(): Promise<string | null> {
  const fromEnv = process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (cachedKey && Date.now() - cachedKey.at < KEY_CACHE_MS) return cachedKey.value;
  let value: string | null = null;
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], { timeout: 5_000 });
      value = stdout.trim() || null;
    } catch {
      value = null;
    }
  }
  cachedKey = { value, at: Date.now() };
  return value;
}

class LinearError extends Error {}

async function linear<T>(key: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(LINEAR_GRAPHQL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: key },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as { data?: T; errors?: { message?: string }[] } | null;
  if (!res.ok || !json || json.errors?.length || !json.data) {
    const message = json?.errors?.[0]?.message ?? `HTTP ${res.status}`;
    throw new LinearError(res.status === 401 || (res.status === 400 && /auth/i.test(message))
      ? "Linear refused the key"
      : `Linear: ${message}`);
  }
  return json.data;
}

async function uploadToLinear(key: string, name: string, contentType: string, bytes: Buffer): Promise<string> {
  const data = await linear<{
    fileUpload: { success: boolean; uploadFile: { uploadUrl: string; assetUrl: string; headers: { key: string; value: string }[] } | null };
  }>(key, `mutation($contentType: String!, $filename: String!, $size: Int!) {
    fileUpload(contentType: $contentType, filename: $filename, size: $size) {
      success
      uploadFile { uploadUrl assetUrl headers { key value } }
    }
  }`, { contentType, filename: name, size: bytes.length });
  const upload = data.fileUpload.uploadFile;
  if (!data.fileUpload.success || !upload) throw new LinearError("Linear: file upload was refused");
  const headers: Record<string, string> = { "content-type": contentType, "cache-control": "public, max-age=31536000" };
  for (const h of upload.headers) headers[h.key] = h.value;
  const put = await fetch(upload.uploadUrl, { method: "PUT", headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(60_000) });
  if (!put.ok) throw new LinearError(`Linear: file upload failed (HTTP ${put.status})`);
  return upload.assetUrl;
}

function titleFrom(body: string) {
  const first = body.split("\n").map((l) => l.trim()).find(Boolean) ?? "Feedback";
  const plain = first.replace(/^#+\s*|^[-*]\s+/, "").replace(/[*_`>]/g, "").trim();
  return plain.length > 90 ? `${plain.slice(0, 87).trimEnd()}…` : plain || "Feedback";
}

function describe(item: StoredFeedback, assets: { name: string; contentType: string; url: string }[]) {
  const lines = [item.body.trim(), ""];
  if (assets.length) {
    lines.push("**Attachments**", "");
    for (const a of assets) {
      lines.push(a.contentType.startsWith("image/") ? `![${a.name}](${a.url})` : `[${a.name}](${a.url})`);
    }
    lines.push("");
  }
  lines.push("---", "");
  if (item.pageUrl) lines.push(`**Page:** [${item.pageTitle?.trim() || item.pageUrl}](${item.pageUrl})`);
  if (item.reporter) lines.push(`**From:** ${item.reporter}`);
  lines.push(`**Sent:** ${item.createdAt}`);
  if (item.viewport || item.userAgent) {
    lines.push("", "+++ Browser", "", [item.viewport, item.userAgent].filter(Boolean).join(" · "), "", "+++");
  }
  lines.push("", "_Sent from Paperclip's Send feedback._");
  return lines.join("\n");
}

async function fileItem(key: string, dir: string, item: StoredFeedback) {
  const assets: { name: string; contentType: string; url: string }[] = [];
  for (const f of item.files) {
    const bytes = await readFile(path.join(dir, f.file));
    assets.push({ name: f.name, contentType: f.contentType, url: await uploadToLinear(key, f.name, f.contentType, bytes) });
  }
  const data = await linear<{ issueCreate: { success: boolean; issue: { identifier: string; url: string } | null } }>(
    key,
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }`,
    {
      input: {
        teamId: process.env.PAPERCLIP_FEEDBACK_LINEAR_TEAM_ID?.trim() || DEFAULT_TEAM_ID,
        projectId: process.env.PAPERCLIP_FEEDBACK_LINEAR_PROJECT_ID?.trim() || DEFAULT_PROJECT_ID,
        title: titleFrom(item.body),
        description: describe(item, assets),
      },
    },
  );
  const issue = data.issueCreate.issue;
  if (!data.issueCreate.success || !issue) throw new LinearError("Linear: the issue wasn't created");
  return issue;
}

async function save(dir: string, item: StoredFeedback) {
  await writeFile(path.join(dir, "feedback.json"), JSON.stringify(item, null, 2));
}

export function linearFeedbackService(db: Db) {
  async function reporterName(userId: string) {
    try {
      const [row] = await db.select({ name: authUsers.name, email: authUsers.email }).from(authUsers).where(eq(authUsers.id, userId)).limit(1);
      return row?.name || row?.email || undefined;
    } catch {
      return undefined;
    }
  }

  async function tryFile(key: string, dir: string, item: StoredFeedback) {
    try {
      const issue = await fileItem(key, dir, item);
      item.linear = { ...issue, filedAt: new Date().toISOString() };
      delete item.lastError;
      await save(dir, item);
      return issue;
    } catch (err) {
      item.lastError = err instanceof Error ? err.message : String(err);
      await save(dir, item);
      return null;
    }
  }

  /** File earlier submissions that were saved while Linear was unreachable. */
  async function filePending(key: string, skipId: string) {
    const root = feedbackDir();
    const entries = await readdir(root).catch(() => [] as string[]);
    for (const entry of entries.sort()) {
      if (entry.endsWith(skipId)) continue;
      const dir = path.join(root, entry);
      const item = await readFile(path.join(dir, "feedback.json"), "utf8").then((s) => JSON.parse(s) as StoredFeedback).catch(() => null);
      if (!item || item.linear) continue;
      if (!(await tryFile(key, dir, item))) return;
    }
  }

  return {
    async submit(input: FeedbackInput): Promise<FeedbackResult> {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const dir = path.join(feedbackDir(), `${createdAt.replace(/[:.]/g, "-")}_${id}`);
      await mkdir(dir, { recursive: true });

      const files: StoredFeedback["files"] = [];
      for (const [i, a] of input.attachments.entries()) {
        const file = `${String(i + 1).padStart(2, "0")}-${safeName(a.name)}`;
        await writeFile(path.join(dir, file), Buffer.from(a.dataBase64, "base64"));
        files.push({ name: a.name, contentType: a.contentType, file });
      }
      const item: StoredFeedback = {
        id,
        createdAt,
        body: input.body,
        pageUrl: input.pageUrl,
        pageTitle: input.pageTitle,
        userAgent: input.userAgent,
        viewport: input.viewport,
        reporter: await reporterName(input.userId),
        files,
      };
      await save(dir, item);

      const key = await linearKey();
      if (!key) {
        return { status: "saved", id, message: "Linear isn't connected on this server yet, so it's saved and will be filed once it is." };
      }
      const issue = await tryFile(key, dir, item);
      if (!issue) {
        return { status: "saved", id, message: `${item.lastError ?? "Linear didn't respond"}. It's saved and will be filed with the next one.` };
      }
      void filePending(key, id).catch(() => undefined);
      return { status: "filed", id, identifier: issue.identifier, url: issue.url };
    },
  };
}
