import fs from "node:fs/promises";
import { and, desc, eq, sql } from "drizzle-orm";
import { issueComments, type Db } from "@paperclipai/db";
import type { IssueCommentPresentation } from "@paperclipai/shared";
import { isCloudManagedInstance } from "../cloud-instance.js";

export interface UnusedSavedFolder {
  savedOn: "project" | "agent" | "task";
  folder: string;
  taskFolder?: string;
}

export interface UnusedSettingNotice {
  title: string;
  body: string;
}

const FOLDER_TITLE = "Saved folder not used";
const SERVICES_TITLE = "Saved services not started";

const here = () => isCloudManagedInstance() ? "hosted Paperclip" : "this Paperclip instance";

async function holdsFiles(folder: string): Promise<boolean> {
  return fs.readdir(folder).then((entries) => entries.length > 0, () => false);
}

const SUBJECT = {
  project: "The folder saved for this project",
  agent: "The working folder saved for this agent",
  task: "The folder this task used before",
} as const;

interface UsedFolder { repoUrl: string | null; projectId: string | null }

export function unusedFolderText(unused: UnusedSavedFolder, used: UsedFolder): string {
  const replacement = used.repoUrl ? "a copy of the project's repository"
    : used.projectId ? "a separate folder" : "its own folder";
  return `${SUBJECT[unused.savedOn]} isn't used on ${here()}. This task works in ${replacement} instead.`;
}

export async function unusedFolderNotice(unused: UnusedSavedFolder, used: UsedFolder): Promise<UnusedSettingNotice> {
  const worked = unused.taskFolder !== undefined && await holdsFiles(unused.taskFolder);
  const next = used.repoUrl
    ? "If something is missing, push it to the repository or attach the files to this task."
    : used.projectId ? "To give agents files, connect a repository to the project or attach the files to this task."
      : "To give the agent files, attach them to this task.";
  return {
    title: FOLDER_TITLE,
    body: `${unusedFolderText(unused, used)} ${worked
      ? "The results of this task's earlier runs are still in the folder it used before, but agents no longer see them."
      : "Paperclip doesn't change files in the saved folder, but agents don't see them."}\n\n${next}${
      isCloudManagedInstance() ? " If you need files from the earlier folder, contact Paperclip support." : ""}`,
  };
}

export function servicesNotStartedNotice(names: string[]): UnusedSettingNotice | null {
  if (names.length === 0) return null;
  return {
    title: SERVICES_TITLE,
    body: `These services are set to start with a task, but ${here()} doesn't start them: ${names.join(", ")}.\n\nIf this task needs one, ask the agent to start it while it works.`,
  };
}

export async function postUnusedSettingNotice(db: Db, input: {
  companyId: string;
  issueId: string;
  runId: string;
  notice: UnusedSettingNotice;
  issuesSvc: {
    addComment: (
      issueId: string, body: string, actor: { runId?: string | null },
      options?: { authorType?: "system"; presentation?: IssueCommentPresentation },
    ) => Promise<unknown>;
  };
}): Promise<void> {
  const [latest] = await db.select({ body: issueComments.body }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId),
    eq(issueComments.issueId, input.issueId),
    eq(issueComments.authorType, "system"),
    sql`${issueComments.presentation}->>'title' = ${input.notice.title}`,
  )).orderBy(desc(issueComments.createdAt), desc(issueComments.id)).limit(1);
  if (latest?.body === input.notice.body) return;
  await input.issuesSvc.addComment(input.issueId, input.notice.body, { runId: input.runId }, {
    authorType: "system",
    presentation: { kind: "system_notice", tone: "warning", title: input.notice.title, density: "compact", detailsDefaultOpen: false },
  });
}
