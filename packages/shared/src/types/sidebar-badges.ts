export interface SidebarBadges {
  inbox: number;
  approvals: number;
  failedRuns: number;
  joinRequests: number;
  /** Unread shared messages the user received. Present only while Chat sharing is on. */
  chatShares?: number;
  /** Conversations with people that hold an unread text message. Present only while Chat sharing is on. */
  directChats?: number;
  /** Visible unread Mine tasks, retained so optimistic archive can adjust the badge. */
  unreadIssueIds?: string[];
}
