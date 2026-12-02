import { z } from "zod";

export const wikiSectionSchema = z.enum(["company", "agent_notes"]);
export type WikiSection = z.infer<typeof wikiSectionSchema>;

const title = z.string().trim().min(1).max(200);
const body = z.string().max(524288);
const keeper = z.uuid().nullable();
const parent = z.uuid().nullable();

export const wikiCreateSchema = z.object({
  title,
  body: body.default(""),
  section: wikiSectionSchema.default("company"),
  parentPageId: parent.optional(),
  keeperAgentId: keeper.optional(),
}).strict();

export const wikiEditSchema = z.object({
  title: title.optional(),
  body: body.optional(),
  baseRevisionId: z.uuid(),
  changeSummary: z.string().trim().max(500).optional(),
}).strict().refine((input) => input.title !== undefined || input.body !== undefined, "Supply a title or body");

export const wikiMoveSchema = z.object({
  parentPageId: parent,
  sortOrder: z.number().int().min(0).max(2147483647),
}).strict();

export const wikiKeeperSchema = z.object({ keeperAgentId: keeper }).strict();
export const wikiQuerySchema = z.string().trim().min(1).max(200);
export const wikiReferenceSchema = z.string().trim().min(1).max(120);

export interface WikiPageSummary {
  id: string;
  companyId: string;
  documentId: string;
  parentPageId: string | null;
  slug: string;
  sortOrder: number;
  section: WikiSection;
  title: string | null;
  keeperAgentId: string | null;
  keeper: { id: string; name: string } | null;
  updatedAt: string;
  createdAt: string;
}

export interface WikiPage extends WikiPageSummary {
  body: string;
  latestRevisionId: string;
  latestRevisionNumber: number;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  lockedAt: string | null;
  canWrite: boolean;
}
