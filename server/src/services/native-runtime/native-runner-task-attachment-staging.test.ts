import express from "express";
import request from "supertest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { agents, assets, companies, createDb, heartbeatRuns, issueAttachments, issues } from "@paperclipai/db";

import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { issueService } from "../issues.js";
import {
  renderNativeRunnerStagedAttachmentPrompt,
  stageNativeRunnerWakeAttachments,
  steeredCommentAttachments,
  type NativeRunnerAttachmentSource,
} from "./native-runner-file-handoff.js";
import {
  createRunnerAttachmentGrant,
  RUNNER_ATTACHMENT_DOWNLOAD_PATH,
  runnerAttachmentDownloadRoutes,
} from "./runner-attachment-download.js";

describe("native task-description attachment staging", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let storage: ReturnType<typeof createStorageService>;
  let workspaceRoot: string;

  const companyId = "10000000-0000-4000-8000-000000000201";
  const agentId = "10000000-0000-4000-8000-000000000202";
  const issueId = "10000000-0000-4000-8000-000000000203";
  const runId = "10000000-0000-4000-8000-000000000204";
  const userId = "task-attachment-user";
  const descriptionBody = Buffer.from("description screenshot bytes", "utf8");
  const commentBody = Buffer.from("wake comment bytes", "utf8");
  let descriptionAttachmentId: string;
  let draftAttachmentId: string;
  let commentId: string;
  let commentAttachmentId: string;
  const binding = { companyId, agentId, issueId, runId };

  async function attach(input: {
    body: Buffer; filename: string; contentType: string; issueCommentId?: string; issueLevel?: boolean;
  }) {
    const stored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: input.filename,
      contentType: input.contentType,
      body: input.body,
    });
    return issueService(db).createAttachment({
      issueId,
      issueCommentId: input.issueCommentId ?? null,
      issueLevel: input.issueLevel,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByUserId: userId,
    });
  }

  async function setWakeComments(comments: Array<{ id: string; attachmentIds: string[] }>) {
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        paperclipWake: {
          comments: comments.map((comment) => ({
            id: comment.id,
            attachments: comment.attachmentIds.map((id) => ({ id })),
          })),
        },
      },
    }).where(eq(heartbeatRuns.id, runId));
  }

  function stage(overrides: Partial<Parameters<typeof stageNativeRunnerWakeAttachments>[0]> = {}) {
    return stageNativeRunnerWakeAttachments({
      db,
      storage,
      binding: { ...binding, workspaceRoot, executionTargetKind: "local" },
      ...overrides,
    });
  }

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-task-attachments-");
    db = createDb(temporary.connectionString);
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "paperclip-task-attachment-workspace-"));
    storage = createStorageService(
      createLocalDiskStorageProvider(await mkdtemp(path.join(tmpdir(), "paperclip-task-attachment-storage-"))),
    );
    await db.insert(companies).values({ id: companyId, name: "Task attachments", issuePrefix: "NTA", issueCounter: 1 });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native task agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "NTA-1",
      title: "Sort this list",
      description: "This list should be sorted alphabetically",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: {},
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));

    descriptionAttachmentId = (await attach({
      body: descriptionBody, filename: "list.png", contentType: "image/png", issueLevel: true,
    })).id;
    // A comment-composer upload that the person removed before sending.
    draftAttachmentId = (await attach({
      body: Buffer.from("removed draft screenshot"), filename: "removed.png", contentType: "image/png",
    })).id;
    commentId = (await issueService(db).addComment(issueId, "Here is another one", { userId })).id;
    commentAttachmentId = (await attach({
      body: commentBody, filename: "comment.png", contentType: "image/png", issueCommentId: commentId,
    })).id;
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("stages task-description attachments on a wake without comments", async () => {
    await setWakeComments([]);
    const staged = await stage();
    try {
      expect(staged.attachments).toEqual([
        expect.objectContaining({
          id: descriptionAttachmentId,
          filename: "list.png",
          contentType: "image/png",
          unavailableReason: null,
          taskAttachment: true,
        }),
      ]);
      const relativePath = staged.attachments[0]!.workspaceRelativePath!;
      await expect(readFile(path.join(workspaceRoot, relativePath))).resolves.toEqual(descriptionBody);
      const prompt = renderNativeRunnerStagedAttachmentPrompt(staged.attachments);
      expect(prompt).toContain(`"id":"${descriptionAttachmentId}"`);
      expect(prompt).toContain(`"taskAttachment":true`);
    } finally {
      await staged.cleanup();
    }
  });

  it("stages an unmarked file that the saved description links to", async () => {
    await setWakeComments([]);
    const legacyBody = Buffer.from("screenshot saved before the issue-level marker");
    const legacy = await attach({ body: legacyBody, filename: "legacy.png", contentType: "image/png" });
    await db.update(issues).set({
      description: `Sort this list\n\n![legacy.png](/api/attachments/${legacy.id}/content)`,
    }).where(eq(issues.id, issueId));
    try {
      const staged = await stage();
      try {
        expect(staged.attachments.map((attachment) => [attachment.id, attachment.taskAttachment])).toEqual([
          [descriptionAttachmentId, true],
          [legacy.id, true],
        ]);
      } finally {
        await staged.cleanup();
      }
    } finally {
      await db.update(issues).set({ description: "This list should be sorted alphabetically" })
        .where(eq(issues.id, issueId));
      await db.delete(issueAttachments).where(eq(issueAttachments.id, legacy.id));
    }
  });

  it("does not stage an agent upload that is marked or linked as a task file", async () => {
    await setWakeComments([]);
    // An agent, for example a low-trust one, can mark its own upload as
    // issue-level and link it from the description. It is not a person's file.
    const stored = await storage.putFile({
      companyId, namespace: `issues/${issueId}`, originalFilename: "agent.png", contentType: "image/png",
      body: Buffer.from("agent-written bytes"),
    });
    const [asset] = await db.insert(assets).values({
      companyId, provider: stored.provider, objectKey: stored.objectKey, contentType: stored.contentType,
      byteSize: stored.byteSize, sha256: stored.sha256, originalFilename: stored.originalFilename,
      createdByAgentId: agentId,
    }).returning();
    const [agentFile] = await db.insert(issueAttachments).values({
      companyId, issueId, assetId: asset!.id, issueLevel: true,
    }).returning();
    await db.update(issues).set({
      description: `Sort this list\n\n![agent.png](/api/attachments/${agentFile!.id}/content)`,
    }).where(eq(issues.id, issueId));
    try {
      const staged = await stage();
      try {
        expect(staged.attachments.map((attachment) => attachment.id)).toEqual([descriptionAttachmentId]);
      } finally {
        await staged.cleanup();
      }
    } finally {
      await db.update(issues).set({ description: "This list should be sorted alphabetically" })
        .where(eq(issues.id, issueId));
      await db.delete(issueAttachments).where(eq(issueAttachments.id, agentFile!.id));
    }
  });

  it("does not stage unsent comment-composer uploads", async () => {
    await setWakeComments([]);
    const staged = await stage();
    try {
      expect(staged.attachments.map((attachment) => attachment.id)).not.toContain(draftAttachmentId);
    } finally {
      await staged.cleanup();
    }
  });

  it("stages the wake comment's files first and marks only description files", async () => {
    await setWakeComments([{ id: commentId, attachmentIds: [commentAttachmentId] }]);
    const staged = await stage();
    try {
      expect(staged.attachments.map((attachment) => [attachment.id, attachment.taskAttachment])).toEqual([
        [commentAttachmentId, undefined],
        [descriptionAttachmentId, true],
      ]);
      expect(renderNativeRunnerStagedAttachmentPrompt(staged.attachments.slice(0, 1)))
        .not.toContain("taskAttachment");
    } finally {
      await staged.cleanup();
    }
  });

  it("keeps a full wake within the staging limit instead of failing", async () => {
    const extra = [];
    for (let index = 0; index < 19; index += 1) {
      extra.push((await attach({
        body: Buffer.from(`comment ${index}`), filename: `extra-${index}.txt`, contentType: "text/plain",
        issueCommentId: commentId,
      })).id);
    }
    await setWakeComments([{ id: commentId, attachmentIds: [commentAttachmentId, ...extra] }]);
    const staged = await stage();
    try {
      expect(staged.attachments).toHaveLength(20);
      expect(staged.attachments.some((attachment) => attachment.taskAttachment)).toBe(false);
    } finally {
      await staged.cleanup();
    }
  });

  it("serves a description file to the Runner only through a wake grant without a comment", async () => {
    await setWakeComments([]);
    const env = { PAPERCLIP_AGENT_JWT_SECRET: randomUUID() };
    const app = express();
    app.use(runnerAttachmentDownloadRoutes(db, storage, env));
    const url = "https://tenant.example/file";
    const description: NativeRunnerAttachmentSource = {
      kind: "wake",
      attachmentId: descriptionAttachmentId,
      sourceCommentId: null,
      contentType: "image/png",
      byteSize: descriptionBody.length,
      sha256: createHash("sha256").update(descriptionBody).digest("hex"),
    };
    const download = (source: NativeRunnerAttachmentSource) => request(app).get(RUNNER_ATTACHMENT_DOWNLOAD_PATH)
      .set("Authorization", `Bearer ${createRunnerAttachmentGrant(binding, source, "turn", url, env).token}`);

    const response = await download(description).expect(200);
    expect(response.body).toEqual(descriptionBody);
    // A description file never authorizes through a comment, and a comment
    // file never authorizes as a description file.
    await download({ ...description, sourceCommentId: commentId }).expect(404);
    await download({
      ...description,
      attachmentId: commentAttachmentId,
      byteSize: commentBody.length,
      sha256: createHash("sha256").update(commentBody).digest("hex"),
    }).expect(404);
    // An unsent composer upload is not a task file.
    const draftBody = Buffer.from("removed draft screenshot");
    await download({
      ...description,
      attachmentId: draftAttachmentId,
      byteSize: draftBody.length,
      sha256: createHash("sha256").update(draftBody).digest("hex"),
    }).expect(404);
    // Historical chat reads always name their source comment.
    expect(() => createRunnerAttachmentGrant(binding, { ...description, kind: "history" }, "turn", url, env))
      .toThrow();

    const local = await stage({
      binding: { ...binding, workspaceRoot, executionTargetKind: "remote" },
      downloadRemoteAttachment: async (source) => {
        expect(source).toEqual(description);
        return "/run/attachment-downloads/list.png";
      },
    });
    expect(local.attachments).toEqual([
      expect.objectContaining({
        id: descriptionAttachmentId,
        runnerLocalPath: "/run/attachment-downloads/list.png",
        taskAttachment: true,
      }),
    ]);
    await local.cleanup();
  });

  it("stages and serves only the files of a person's message that joins the running turn", async () => {
    await setWakeComments([]);
    const env = { PAPERCLIP_AGENT_JWT_SECRET: randomUUID() };
    const app = express();
    app.use(runnerAttachmentDownloadRoutes(db, storage, env));
    const steered = await issueService(db).addComment(issueId, "See this", { userId });
    const body = Buffer.from("steered screenshot");
    const file = await attach({ body, filename: "steered.png", contentType: "image/png", issueCommentId: steered.id });
    const agentComment = await issueService(db).addComment(issueId, "Agent note", { agentId });
    await attach({ body, filename: "agent.png", contentType: "image/png", issueCommentId: agentComment.id });

    const local = await stage({ steeredCommentId: steered.id });
    try {
      expect(local.attachments).toEqual([
        expect.objectContaining({ id: file.id, filename: "steered.png", unavailableReason: null }),
      ]);
      await expect(readFile(path.join(workspaceRoot, local.attachments[0]!.workspaceRelativePath!))).resolves.toEqual(body);
    } finally {
      await local.cleanup();
    }
    expect((await stage({ steeredCommentId: agentComment.id })).attachments).toEqual([]);
    const byComment = await steeredCommentAttachments(db, {
      companyId, issueId, commentIds: [steered.id, agentComment.id, "not-a-comment"],
    });
    expect([...byComment]).toEqual([[steered.id, { ids: [file.id], byteSize: body.length }]]);

    const stalled = new AbortController();
    const stalledStage = stage({
      steeredCommentId: steered.id,
      signal: stalled.signal,
      storage: {
        ...storage,
        getObject: async () => {
          queueMicrotask(() => stalled.abort());
          return { stream: new Readable({ read() {} }), contentLength: body.length };
        },
      },
    });
    expect((await stalledStage).attachments).toEqual([
      expect.objectContaining({ id: file.id, unavailableReason: "attachment_staging_failed" }),
    ]);
    await (await stalledStage).cleanup();

    let source!: NativeRunnerAttachmentSource;
    await (await stage({
      steeredCommentId: steered.id,
      binding: { ...binding, workspaceRoot, executionTargetKind: "remote" },
      downloadRemoteAttachment: async (requested) => {
        source = requested;
        return "/run/attachment-downloads/steered.png";
      },
    })).cleanup();
    expect(source).toMatchObject({ kind: "steered", attachmentId: file.id, sourceCommentId: steered.id });
    const download = (requested: NativeRunnerAttachmentSource) => request(app).get(RUNNER_ATTACHMENT_DOWNLOAD_PATH)
      .set("Authorization", `Bearer ${createRunnerAttachmentGrant(binding, requested, "turn", "https://tenant.example/file", env).token}`);
    expect((await download(source).expect(200)).body).toEqual(body);
    await download({ ...source, kind: "wake" }).expect(404);
    await download({ ...source, sourceCommentId: commentId }).expect(404);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    try {
      await download(source).expect(404);
      await expect(stage({ steeredCommentId: steered.id })).rejects.toThrow();
    } finally {
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    }
  });
});
