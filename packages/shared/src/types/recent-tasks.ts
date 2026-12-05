/** Most tasks the server keeps in one person's Recents for a company. */
export const RECENT_TASKS_MAX_ENTRIES = 200;

export interface RecentTaskRecord {
  issueId: string;
  /** When the person last acted on the task (server time, ISO 8601). */
  recordedAt: string;
}

export interface RecentTaskList {
  entries: RecentTaskRecord[];
}
