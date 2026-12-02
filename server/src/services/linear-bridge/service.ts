import type { Db } from "@paperclipai/db";
import { linearIssueSyncs, linearProjectLinks, projects } from "@paperclipai/db";
import type {
  LinearBridgeSyncSummary,
  LinearIssueRef,
  LinearProjectLink,
  LinearProjectOption,
  LinkLinearProjectInput,
} from "@paperclipai/shared";
import { and, eq, isNull } from "drizzle-orm";
import { badRequest, conflict, notFound, unprocessable } from "../../errors.js";
import { runLinearBridgeSync, type BridgeLink, type BridgeStore } from "./engine.js";
import { createLinearBridgeClient, resolveLinearBridgeKey, type LinearBridgeClient } from "./linear-client.js";
import { parseLinearProjectRef } from "./mapping.js";
import { linearBridgeStore } from "./store.js";

type LinkRow = typeof linearProjectLinks.$inferSelect;

export interface LinearBridgeDeps {
  /** Builds the Linear client for a company; null when no key is available. Tests pass a mock. */
  client?: (companyId: string) => Promise<LinearBridgeClient | null>;
  store?: (link: BridgeLink & { linkedByUserId: string | null }) => BridgeStore;
  now?: () => Date;
}

function toLink(row: LinkRow): LinearProjectLink {
  return {
    projectId: row.projectId,
    linearProjectId: row.linearProjectId,
    linearProjectName: row.linearProjectName,
    linearProjectUrl: row.linearProjectUrl,
    linearTeamId: row.linearTeamId,
    linearTeamKey: row.linearTeamKey,
    linkedAt: row.linkedAt.toISOString(),
    lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
    lastSyncStatus: (row.lastSyncStatus as LinearProjectLink["lastSyncStatus"]) ?? null,
    lastSyncErrors: row.lastSyncErrors ?? [],
    lastSyncSummary: (row.lastSyncSummary as unknown as LinearBridgeSyncSummary | null) ?? null,
  };
}

const NO_KEY = "Linear isn't connected on this server. Add a Linear key in Settings → Notifications → Connected sources.";

export function linearBridgeService(db: Db, deps: LinearBridgeDeps = {}) {
  const now = deps.now ?? (() => new Date());
  const clientFor = deps.client ?? (async (companyId: string) => {
    const key = await resolveLinearBridgeKey(db, companyId);
    return key ? createLinearBridgeClient(key) : null;
  });
  const storeFor = deps.store ?? ((link: BridgeLink & { linkedByUserId: string | null }) => linearBridgeStore(db, link));

  async function requireClient(companyId: string) {
    const client = await clientFor(companyId);
    if (!client) throw unprocessable(NO_KEY);
    return client;
  }

  async function activeLinkRow(companyId: string, projectId: string) {
    const [row] = await db
      .select()
      .from(linearProjectLinks)
      .where(and(
        eq(linearProjectLinks.companyId, companyId),
        eq(linearProjectLinks.projectId, projectId),
        isNull(linearProjectLinks.unlinkedAt),
      ));
    return row ?? null;
  }

  async function requireProject(companyId: string, projectId: string) {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.id, projectId)));
    if (!project) throw notFound("Project not found");
  }

  // One pass per project at a time; a second request joins the running one.
  const running = new Map<string, Promise<LinearBridgeSyncSummary>>();

  async function syncRow(row: LinkRow, dryRun: boolean): Promise<LinearBridgeSyncSummary> {
    const client = await clientFor(row.companyId);
    const link: BridgeLink & { linkedByUserId: string | null } = {
      companyId: row.companyId,
      projectId: row.projectId,
      linearProjectId: row.linearProjectId,
      linearTeamId: row.linearTeamId,
      linearTeamKey: row.linearTeamKey,
      linkedAt: row.linkedAt,
      linkedByUserId: row.linkedByUserId,
    };
    let summary: LinearBridgeSyncSummary;
    if (!client) {
      if (dryRun) throw unprocessable(NO_KEY);
      summary = {
        dryRun, create: 0, match: 0, update: 0, createInLinear: 0, conflicts: 0, commentsFromLinear: 0,
        commentsToLinear: 0, skipped: 0, unchanged: 0, errors: [NO_KEY],
        samples: { create: [], match: [], update: [], createInLinear: [] },
      };
    } else {
      try {
        summary = await runLinearBridgeSync({ link, store: storeFor(link), client, dryRun, now });
      } catch (err) {
        if (dryRun) throw err;
        summary = {
          dryRun, create: 0, match: 0, update: 0, createInLinear: 0, conflicts: 0, commentsFromLinear: 0,
          commentsToLinear: 0, skipped: 0, unchanged: 0, errors: [err instanceof Error ? err.message : String(err)],
          samples: { create: [], match: [], update: [], createInLinear: [] },
        };
      }
    }
    // A dry run writes nothing, not even its own report.
    if (!dryRun) {
      const touched = summary.create + summary.match + summary.update + summary.createInLinear;
      const status = summary.errors.length === 0 ? "ok" : touched > 0 || summary.unchanged > 0 ? "partial" : "error";
      await db
        .update(linearProjectLinks)
        .set({
          lastSyncAt: now(),
          lastSyncStatus: status,
          lastSyncErrors: summary.errors.slice(0, 20),
          lastSyncSummary: summary as unknown as Record<string, unknown>,
          updatedAt: now(),
        })
        .where(eq(linearProjectLinks.id, row.id));
    }
    return summary;
  }

  function sync(row: LinkRow, dryRun: boolean) {
    const key = `${row.projectId}:${dryRun ? "dry" : "live"}`;
    const existing = running.get(key);
    if (existing) return existing;
    const work = syncRow(row, dryRun).finally(() => running.delete(key));
    running.set(key, work);
    return work;
  }

  return {
    async getLink(companyId: string, projectId: string): Promise<LinearProjectLink | null> {
      await requireProject(companyId, projectId);
      const row = await activeLinkRow(companyId, projectId);
      return row ? toLink(row) : null;
    },

    async listLinearProjects(companyId: string): Promise<LinearProjectOption[]> {
      const client = await requireClient(companyId);
      return client.listProjects();
    },

    /** Links a project by hand. Reads the Linear project once to confirm it and its team; writes nothing to Linear. */
    async link(companyId: string, projectId: string, input: LinkLinearProjectInput, userId: string | null): Promise<LinearProjectLink> {
      await requireProject(companyId, projectId);
      const ref = parseLinearProjectRef(input.linearProject);
      if (!ref) throw badRequest("Paste a Linear project URL (linear.app/…/project/…) or its id");
      const client = await requireClient(companyId);
      const project = await client.getProject(ref);
      if (!project) throw notFound("Linear has no project at that address, or this key can't see it");
      const team = input.linearTeamId
        ? project.teams.find((t) => t.id === input.linearTeamId)
        : project.teams.length === 1 ? project.teams[0] : undefined;
      if (!team) {
        throw unprocessable(input.linearTeamId
          ? "That team isn't one of this Linear project's teams"
          : `This Linear project belongs to ${project.teams.length} teams; choose one`, {
          teams: project.teams,
        });
      }
      const [other] = await db
        .select({ projectId: linearProjectLinks.projectId })
        .from(linearProjectLinks)
        .where(and(
          eq(linearProjectLinks.companyId, companyId),
          eq(linearProjectLinks.linearProjectId, project.id),
          isNull(linearProjectLinks.unlinkedAt),
        ));
      if (other && other.projectId !== projectId) throw conflict("That Linear project is already linked to another Paperclip project");

      const at = now();
      const values = {
        linearProjectId: project.id,
        linearProjectName: project.name,
        linearProjectUrl: project.url,
        linearTeamId: team.id,
        linearTeamKey: team.key,
        linkedByUserId: userId,
        linkedAt: at,
        unlinkedAt: null,
        lastSyncAt: null,
        lastSyncStatus: null,
        lastSyncErrors: null,
        lastSyncSummary: null,
        updatedAt: at,
      };
      const [row] = await db
        .insert(linearProjectLinks)
        .values({ companyId, projectId, ...values })
        .onConflictDoUpdate({ target: linearProjectLinks.projectId, set: values })
        .returning();
      return toLink(row!);
    },

    /** Stops syncing. Tasks, Linear issues and sync state all stay. */
    async unlink(companyId: string, projectId: string) {
      await requireProject(companyId, projectId);
      await db
        .update(linearProjectLinks)
        .set({ unlinkedAt: now(), updatedAt: now() })
        .where(and(eq(linearProjectLinks.companyId, companyId), eq(linearProjectLinks.projectId, projectId)));
    },

    async syncProject(companyId: string, projectId: string, options: { dryRun?: boolean; afterCurrent?: boolean } = {}) {
      await requireProject(companyId, projectId);
      const row = await activeLinkRow(companyId, projectId);
      if (!row) throw unprocessable("This project isn't linked to Linear");
      const dryRun = options.dryRun ?? false;
      // A caller that just committed a task needs a pass that reads after that commit.
      if (options.afterCurrent) await running.get(`${projectId}:${dryRun ? "dry" : "live"}`)?.catch(() => {});
      const summary = await sync(row, dryRun);
      const fresh = await activeLinkRow(companyId, projectId);
      return { summary, link: fresh ? toLink(fresh) : null };
    },

    /** Every active link, one after another. Used by the poller. */
    async syncAll(isStopped: () => boolean = () => false) {
      const rows = await db.select().from(linearProjectLinks).where(isNull(linearProjectLinks.unlinkedAt));
      for (const row of rows) {
        if (isStopped()) return;
        await sync(row, false);
      }
    },

    async issueRefs(companyId: string, projectId: string): Promise<LinearIssueRef[]> {
      const rows = await db
        .select()
        .from(linearIssueSyncs)
        .where(and(eq(linearIssueSyncs.companyId, companyId), eq(linearIssueSyncs.projectId, projectId)));
      return rows.map((r) => ({ issueId: r.issueId, linearIssueId: r.linearIssueId, identifier: r.linearIdentifier, url: r.linearUrl }));
    },

    async issueRef(companyId: string, issueId: string): Promise<LinearIssueRef | null> {
      const [r] = await db
        .select()
        .from(linearIssueSyncs)
        .where(and(eq(linearIssueSyncs.companyId, companyId), eq(linearIssueSyncs.issueId, issueId)));
      return r ? { issueId: r.issueId, linearIssueId: r.linearIssueId, identifier: r.linearIdentifier, url: r.linearUrl } : null;
    },

    async issueRefProjectId(companyId: string, issueId: string): Promise<string | null> {
      const [r] = await db
        .select({ projectId: linearIssueSyncs.projectId })
        .from(linearIssueSyncs)
        .where(and(eq(linearIssueSyncs.companyId, companyId), eq(linearIssueSyncs.issueId, issueId)));
      return r?.projectId ?? null;
    },
  };
}
