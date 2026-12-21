import { ISSUE_DISPLAY_STATUSES, ISSUE_STATUSES } from "@paperclipai/shared";
import { badRequest } from "../errors.js";

const createStatusFilterParser =
  (label: string, allowed: readonly string[]) =>
  (input: string | readonly string[] | undefined): string[] => {
    if (input == null) return [];
    const entries = Array.isArray(input)
      ? input
      : typeof input === "string"
        ? [input]
        : [];
    const statuses = entries
      .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
      .map((status) => status.trim())
      .filter(Boolean);
    const unknown = statuses.filter((status) => !allowed.includes(status));
    if (unknown.length > 0) {
      throw badRequest(`Unknown ${label}: ${unknown.join(", ")}`, { allowed });
    }
    return statuses;
  };

export const parseStatusFilter = createStatusFilterParser("issue status", ISSUE_STATUSES);

export const parseDisplayStatusFilter = createStatusFilterParser(
  "issue display status",
  ISSUE_DISPLAY_STATUSES,
);
