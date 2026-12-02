import { and, asc, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { agents, companies, documents, wikiPages, type Db } from "@paperclipai/db";
import {
  isUuidLike,
  type wikiCreateSchema,
  type wikiEditSchema,
  type wikiMoveSchema,
} from "@paperclipai/shared";
import type { z } from "zod";
import { assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { documentService } from "./documents.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PageRow = typeof wikiPages.$inferSelect;
type WikiActor = Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId"> & {
  readOnly?: boolean;
};

const summary = {
  id: wikiPages.id,
  companyId: wikiPages.companyId,
  documentId: wikiPages.documentId,
  parentPageId: wikiPages.parentPageId,
  slug: wikiPages.slug,
  sortOrder: wikiPages.sortOrder,
  section: wikiPages.section,
  keeperAgentId: wikiPages.keeperAgentId,
  keeper: { id: agents.id, name: agents.name },
  title: documents.title,
  createdAt: wikiPages.createdAt,
  updatedAt: wikiPages.updatedAt,
};

const documentJoin = and(eq(documents.id, wikiPages.documentId), eq(documents.companyId, wikiPages.companyId));
const keeperJoin = and(eq(agents.id, wikiPages.keeperAgentId), eq(agents.companyId, wikiPages.companyId));
const active = (companyId: string) => and(eq(wikiPages.companyId, companyId), isNull(wikiPages.archivedAt));

function canWrite(actor: WikiActor, page: { section: PageRow["section"]; keeperAgentId: string | null }) {
  return !actor.readOnly && (actor.actorType === "user" || (
    !!actor.agentId && (page.section === "company" || page.keeperAgentId === actor.agentId)
  ));
}

function requireWrite(actor: WikiActor, page: Parameters<typeof canWrite>[1]) {
  if (!canWrite(actor, page)) throw forbidden("Only the keeper or a board user can write this agent note");
}

function documentActor(actor: WikiActor) {
  return {
    createdByAgentId: actor.agentId,
    createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    createdByRunId: actor.actorType === "agent" ? actor.runId : null,
  };
}

async function requireKeeper(tx: Tx, companyId: string, keeperAgentId: string | null) {
  if (!keeperAgentId) return;
  const [keeper] = await tx.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, keeperAgentId)));
  if (!keeper) throw badRequest("Keeper must belong to this company");
}

function requireParent(pages: PageRow[], page: Pick<PageRow, "section" | "parentPageId">, movingId?: string) {
  const parents = new Map(pages.map((item) => [item.id, item]));
  let parentId = page.parentPageId;
  while (parentId) {
    if (parentId === movingId) throw badRequest("A page cannot move under itself or a descendant");
    const parent = parents.get(parentId);
    if (!parent || parent.section !== page.section) throw badRequest("Parent must be an active page in the same section");
    parentId = parent.parentPageId;
  }
}

function siblings(pages: PageRow[], page: Pick<PageRow, "section" | "parentPageId">) {
  return pages.filter((item) => item.section === page.section && item.parentPageId === page.parentPageId);
}

function slugFor(title: string, used: Set<string>) {
  const base = title.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").slice(0, 100).replace(/^-+|-+$/g, "") || "page";
  // UUID-shaped references always address IDs.
  const stem = isUuidLike(base) ? `page-${base}` : base;
  let slug = stem;
  for (let index = 2; used.has(slug); index++) slug = `${stem}-${index}`;
  return slug;
}

export function wikiService(db: Db) {
  const revisions = documentService(db);

  async function detail(runner: Db | Tx, companyId: string, reference: string, actor: WikiActor) {
    const [page] = await runner.select({
      ...summary, body: documents.latestBody, latestRevisionId: documents.latestRevisionId,
      latestRevisionNumber: documents.latestRevisionNumber, lockedAt: documents.lockedAt,
      updatedByAgentId: documents.updatedByAgentId, updatedByUserId: documents.updatedByUserId,
    }).from(wikiPages).innerJoin(documents, documentJoin).leftJoin(agents, keeperJoin)
      .where(and(active(companyId), isUuidLike(reference) ? eq(wikiPages.id, reference) : eq(wikiPages.slug, reference)));
    if (!page) throw notFound("Wiki page not found");
    return { ...page, canWrite: canWrite(actor, page) };
  }

  async function mutate(
    companyId: string, actor: WikiActor, action: string,
    change: (tx: Tx, pages: PageRow[]) => Promise<string>,
  ) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      if (actor.actorType === "agent" && actor.runId) {
        const run = await assertAgentRunWriteAllowed(tx as unknown as Db, companyId, actor);
        if (!run) throw forbidden("Run binding unavailable");
      }
      // Serialize tree changes and permission checks against keeper reassignment.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`wiki:${companyId}`}, 0))`);
      const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
      if (!company) throw notFound("Company not found");
      const pages = await tx.select().from(wikiPages).where(active(companyId))
        .orderBy(asc(wikiPages.sortOrder), asc(wikiPages.id));
      const id = await change(tx, pages);
      await logActivity(tx as unknown as Db, {
        ...actor, companyId, action: `wiki_page.${action}`, entityType: "wiki_page", entityId: id,
      }, publications);
      return action === "archived" ? null : detail(tx, companyId, id, actor);
    });
    for (const publication of publications) publishActivity(publication);
    return result;
  }

  function existing(pages: PageRow[], reference: string, actor: WikiActor) {
    const page = pages.find((row) => isUuidLike(reference) ? row.id === reference.toLowerCase() : row.slug === reference);
    if (!page) throw notFound("Wiki page not found");
    requireWrite(actor, page);
    return page;
  }

  function updatePage(tx: Tx, page: PageRow, values: Partial<PageRow>) {
    return tx.update(wikiPages).set(values).where(and(eq(wikiPages.companyId, page.companyId), eq(wikiPages.id, page.id)));
  }

  return {
    async list(companyId: string, q?: string) {
      const pattern = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
      const query = db.select(summary).from(wikiPages).innerJoin(documents, documentJoin).leftJoin(agents, keeperJoin)
        .where(and(active(companyId), pattern ? or(ilike(documents.title, pattern), ilike(documents.latestBody, pattern)) : undefined));
      return pattern
        ? query.orderBy(desc(documents.updatedAt), asc(wikiPages.id)).limit(50)
        : query.orderBy(asc(wikiPages.sortOrder), asc(wikiPages.id));
    },
    get: (companyId: string, reference: string, actor: WikiActor) => detail(db, companyId, reference, actor),
    create: (companyId: string, actor: WikiActor, input: z.infer<typeof wikiCreateSchema>) =>
      mutate(companyId, actor, "created", async (tx, pages) => {
        const keeperAgentId = input.keeperAgentId === undefined && input.section === "agent_notes"
          ? actor.agentId ?? null : input.keeperAgentId ?? null;
        const page = { section: input.section, parentPageId: input.parentPageId ?? null, keeperAgentId };
        requireWrite(actor, page);
        requireParent(pages, page);
        await requireKeeper(tx, companyId, keeperAgentId);
        const slugs = await tx.select({ slug: wikiPages.slug }).from(wikiPages).where(eq(wikiPages.companyId, companyId));
        const { document } = await revisions.createStandaloneDocument(tx, {
          companyId, title: input.title, body: input.body, format: "markdown", ...documentActor(actor),
        });
        const last = siblings(pages, page).at(-1);
        const [created] = await tx.insert(wikiPages).values({
          ...page, companyId, documentId: document.id, slug: slugFor(input.title, new Set(slugs.map((row) => row.slug))),
          sortOrder: last ? last.sortOrder + 1 : 0,
        }).returning({ id: wikiPages.id });
        return created.id;
      }),
    edit: (companyId: string, reference: string, actor: WikiActor, input: z.infer<typeof wikiEditSchema>) =>
      mutate(companyId, actor, "updated", async (tx, pages) => {
        const page = existing(pages, reference, actor);
        const { document } = await revisions.editStandaloneDocument(tx, {
          ...input, companyId, documentId: page.documentId, ...documentActor(actor),
        });
        await updatePage(tx, page, { updatedAt: document.updatedAt });
        return page.id;
      }),
    move: (companyId: string, reference: string, actor: WikiActor, input: z.infer<typeof wikiMoveSchema>) =>
      mutate(companyId, actor, "moved", async (tx, pages) => {
        const page = existing(pages, reference, actor);
        const destination = { ...page, parentPageId: input.parentPageId };
        requireParent(pages, destination, page.id);
        const neighbors = siblings(pages, destination).filter((item) => item.id !== page.id);
        neighbors.splice(input.sortOrder, 0, destination);
        for (const [sortOrder, neighbor] of neighbors.entries()) {
          if (neighbor.id === page.id) {
            await updatePage(tx, page, { parentPageId: input.parentPageId, sortOrder, updatedAt: new Date() });
          } else if (neighbor.sortOrder !== sortOrder) {
            await updatePage(tx, neighbor, { sortOrder });
          }
        }
        return page.id;
      }),
    setKeeper: (companyId: string, reference: string, actor: WikiActor, keeperAgentId: string | null) =>
      mutate(companyId, actor, "keeper_changed", async (tx, pages) => {
        const page = existing(pages, reference, actor);
        requireWrite(actor, { ...page, keeperAgentId });
        await requireKeeper(tx, companyId, keeperAgentId);
        await updatePage(tx, page, { keeperAgentId, updatedAt: new Date() });
        return page.id;
      }),
    archive: (companyId: string, reference: string, actor: WikiActor) =>
      mutate(companyId, actor, "archived", async (tx, pages) => {
        const page = existing(pages, reference, actor);
        if (pages.some((item) => item.parentPageId === page.id)) throw conflict("Move or archive child pages first");
        const now = new Date();
        await updatePage(tx, page, { archivedAt: now, updatedAt: now });
        return page.id;
      }),
  };
}
