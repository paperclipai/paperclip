import fs from "node:fs/promises";
import { and, desc, eq, sql } from "drizzle-orm";
import { issueComments, type Db } from "@paperclipai/db";
import type { IssueCommentPresentation } from "@paperclipai/shared";
import { isCloudManagedInstance } from "../cloud-instance.js";

/** A saved folder this run does not use because agents here work only in their own environment. */
export interface UnusedSavedFolder {
  savedOn: "project" | "agent" | "task";
  folder: string;
  /** Set when this task already worked in a folder that is no longer used. */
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

/** What replaces the saved folder, in plain words. Neither folder is named. */
export function unusedFolderText(unused: UnusedSavedFolder, used: UsedFolder): string {
  const replacement = used.repoUrl ? "a copy of the project's repository"
    : used.projectId ? "a separate folder for the project" : "its own folder";
  return `${SUBJECT[unused.savedOn]} isn't used on ${here()}. This task works in ${replacement} instead.`;
}

/** The message for the task, or null when the saved folder holds no files to miss. */
export async function unusedFolderNotice(unused: UnusedSavedFolder, used: UsedFolder): Promise<UnusedSettingNotice | null> {
  const worked = unused.taskFolder !== undefined && await holdsFiles(unused.taskFolder);
  if (!worked && !await holdsFiles(unused.folder)) return null;
  const next = used.repoUrl
    ? "If something is missing, push it to the repository or attach the files to this task."
    : used.projectId ? "To give agents files, connect a repository to the project or attach the files to this task."
      : "To give the agent files, attach them to this task.";
  return {
    title: FOLDER_TITLE,
    body: `${unusedFolderText(unused, used)} The files in the earlier folder${
      worked ? ", including the results of this task's earlier runs," : ""} are still there, but agents no longer see them.\n\n${next}${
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

/** Posts a notice on the task once, and again only when its text changes. */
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
