import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { ideaGuidance, ideas, issues } from "@paperclipai/db";
import {
  DEFAULT_IDEA_GUIDANCE,
  IDEA_DEFAULT_SCORE,
  type CreateIdea,
  type Idea,
  type IdeaGuidance,
  type IdeaStatus,
  type UpdateIdea,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";

export interface IdeaAuthor {
  agentId: string | null;
  userId: string | null;
  runId: string | null;
}

export function ideaService(db: Db) {
  async function getById(id: string): Promise<Idea | null> {
    const [row] = await db.select().from(ideas).where(eq(ideas.id, id)).limit(1);
    return (row as Idea | undefined) ?? null;
  }

  return {
    getById,

    list: async (companyId: string, status: IdeaStatus | "all" = "all"): Promise<Idea[]> => {
      const where = status === "all"
        ? eq(ideas.companyId, companyId)
        : and(eq(ideas.companyId, companyId), eq(ideas.status, status));
      const rows = await db
        .select()
        .from(ideas)
        .where(where)
        .orderBy(desc(ideas.score), desc(ideas.createdAt))
        .limit(500);
      return rows as Idea[];
    },

    /**
     * Saves an idea. An open idea with the same title is the same idea: the
     * caller gets it back with `created: false`, so a retry never duplicates it.
     */
    create: async (
      companyId: string,
      input: CreateIdea,
      author: IdeaAuthor,
    ): Promise<{ idea: Idea; created: boolean }> => {
      const title = input.title.trim();
      const [existing] = await db
        .select()
        .from(ideas)
        .where(and(
          eq(ideas.companyId, companyId),
          eq(ideas.status, "open"),
          sql`lower(${ideas.title}) = lower(${title})`,
        ))
        .limit(1);
      if (existing) return { idea: existing as Idea, created: false };

      const [row] = await db
        .insert(ideas)
        .values({
          companyId,
          authorAgentId: author.agentId,
          authorUserId: author.userId,
          runId: author.runId,
          kind: input.kind,
          title,
          why: input.why.trim(),
          impact: input.impact?.trim() || null,
          score: input.score ?? IDEA_DEFAULT_SCORE,
        })
        .returning();
      return { idea: row as Idea, created: true };
    },

    update: async (idea: Idea, patch: UpdateIdea, userId: string | null): Promise<Idea> => {
      if (patch.issueId) {
        const [issue] = await db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.id, patch.issueId), eq(issues.companyId, idea.companyId)))
          .limit(1);
        if (!issue) throw unprocessable("The linked task is not in this company");
      }
      const now = new Date();
      const reopening = patch.status === "open";
      const [row] = await db
        .update(ideas)
        .set({
          status: patch.status,
          comment: reopening ? null : patch.comment?.trim() || null,
          issueId: patch.status === "accepted" ? patch.issueId ?? idea.issueId : null,
          resolvedByUserId: reopening ? null : userId,
          resolvedAt: reopening ? null : now,
          updatedAt: now,
        })
        .where(and(eq(ideas.id, idea.id), eq(ideas.companyId, idea.companyId)))
        .returning();
      if (!row) throw notFound("Idea not found");
      return row as Idea;
    },

    getGuidance: async (companyId: string): Promise<IdeaGuidance> => {
      const [row] = await db.select().from(ideaGuidance).where(eq(ideaGuidance.companyId, companyId)).limit(1);
      if (!row) {
        return { companyId, prompt: DEFAULT_IDEA_GUIDANCE, isDefault: true, updatedByUserId: null, updatedAt: null };
      }
      return {
        companyId,
        prompt: row.prompt,
        isDefault: false,
        updatedByUserId: row.updatedByUserId,
        updatedAt: row.updatedAt,
      };
    },

    /** An empty prompt restores the default guidance. */
    setGuidance: async (companyId: string, prompt: string, userId: string | null): Promise<IdeaGuidance> => {
      const trimmed = prompt.trim();
      if (!trimmed) {
        await db.delete(ideaGuidance).where(eq(ideaGuidance.companyId, companyId));
        return { companyId, prompt: DEFAULT_IDEA_GUIDANCE, isDefault: true, updatedByUserId: null, updatedAt: null };
      }
      const now = new Date();
      const [row] = await db
        .insert(ideaGuidance)
        .values({ companyId, prompt: trimmed, updatedByUserId: userId, updatedAt: now })
        .onConflictDoUpdate({
          target: ideaGuidance.companyId,
          set: { prompt: trimmed, updatedByUserId: userId, updatedAt: now },
        })
        .returning();
      return {
        companyId,
        prompt: row!.prompt,
        isDefault: false,
        updatedByUserId: row!.updatedByUserId,
        updatedAt: row!.updatedAt,
      };
    },
  };
}
