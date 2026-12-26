import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { createIssueListTiming, type IssueListViewDimension } from "../services/issue-list-timing.js";
import { z } from "zod";
import { createIssueLabelSchema, updateIssueLabelSchema, isUuidLike } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { ISSUE_LIST_DEFAULT_LIMIT, ISSUE_LIST_MAX_LIMIT, type IssueFilters, clampIssueListLimit, logActivity } from "../services/index.js";
import { parseCanonicalKvLabelFilters, resolveCanonicalChannelListFilter } from "../services/issue-structured-fields.js";
import { forbidden } from "../errors.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { coordinateIssueListGet, estimatedJsonBytes, issueListRequestKey, logIssueListRequest, parseIssueListScopeQueryParam, parseIssueListUuidQueryParams, requestMatchesEtag, setIssueListPaginationHeaders } from "./issue-list-cache.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  actorCanReadCompanyScope: (...args: any[]) => any;
  db: Db;
  filterIssuesForActor: (...args: any[]) => any;
  isTaskBridgeKeyActor: (...args: any[]) => any;
  opts: any;
  parseOptionalBooleanQuery: (...args: any[]) => any;
  prepareIssueListForActor: ReturnType<typeof createIssueChatInboxHelpers>["prepareIssueListForActor"];
  resolveAgentTrustForIssue: (...args: any[]) => any;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueListLabelRoutes(ctx: Ctx) {
  const { actorCanReadCompanyScope, db, filterIssuesForActor, isTaskBridgeKeyActor, opts, parseOptionalBooleanQuery, prepareIssueListForActor, resolveAgentTrustForIssue, svc } = ctx;
  const router = ctx.router;
  router.get("/companies/:companyId/issues", async (req, res) => {
    const startedAt = Date.now();
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({
        error: "Task bridge keys cannot use company-wide issue list APIs",
      });
      return;
    }
    const assigneeUserFilterRaw = req.query.assigneeUserId as
      string | undefined;
    const touchedByUserFilterRaw = req.query.touchedByUserId as
      string | undefined;
    const inboxArchivedByUserFilterRaw = req.query.inboxArchivedByUserId as
      string | undefined;
    const unreadForUserFilterRaw = req.query.unreadForUserId as
      string | undefined;
    if (req.query.includeReadState !== undefined && !["true", "false"].includes(req.query.includeReadState as string)) {
      res.status(400).json({ error: "includeReadState must be true or false" });
      return;
    }
    const includeReadState = req.query.includeReadState === "true";
    if (includeReadState && req.actor.type !== "board") {
      res.status(403).json({ error: "includeReadState requires board authentication" });
      return;
    }
    const assigneeUserId =
      assigneeUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : assigneeUserFilterRaw;
    const touchedByUserId =
      touchedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : touchedByUserFilterRaw;
    const inboxArchivedByUserId =
      inboxArchivedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : inboxArchivedByUserFilterRaw;
    const unreadForUserId =
      unreadForUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : unreadForUserFilterRaw;
    const rawLimit = req.query.limit as string | undefined;
    const parsedLimit =
      rawLimit !== undefined && /^\d+$/.test(rawLimit)
        ? Number.parseInt(rawLimit, 10)
        : null;
    const limit =
      parsedLimit === null
        ? ISSUE_LIST_DEFAULT_LIMIT
        : clampIssueListLimit(parsedLimit);
    const rawOffset = req.query.offset as string | undefined;
    const parsedOffset =
      rawOffset !== undefined && /^\d+$/.test(rawOffset)
        ? Number.parseInt(rawOffset, 10)
        : null;
    const attention = req.query.attention as string | undefined;
    const sortField = req.query.sortField as string | undefined;
    const sortDir = req.query.sortDir as string | undefined;
    const view = req.query.view as string | undefined;
    const issueIds = typeof req.query.ids === "string" ? [...new Set(req.query.ids.split(","))] : undefined;
    const parentIds = typeof req.query.parentIds === "string" ? [...new Set(req.query.parentIds.split(","))] : undefined;
    const oneChildPerParent = parseOptionalBooleanQuery(req.query.oneChildPerParent);
    if (oneChildPerParent === null || (oneChildPerParent && (view !== "index" || !parentIds))) {
      res.status(400).json({ error: "oneChildPerParent must be a boolean and requires view=index with parentIds" });
      return;
    }
    if (req.query.ids !== undefined && (!issueIds?.length || issueIds.length > 100 || issueIds.some((id) => !z.string().uuid().safeParse(id).success))) {
      res.status(400).json({ error: "ids must contain one to 100 comma-separated UUIDs" });
      return;
    }
    if (req.query.parentIds !== undefined && (!parentIds?.length || parentIds.length > 100 || parentIds.some((id) => !z.string().uuid().safeParse(id).success))) {
      res.status(400).json({ error: "parentIds must contain one to 100 comma-separated UUIDs" });
      return;
    }
    if ((issueIds || parentIds) && (attention || (view !== "index" && view !== "rows"))) {
      res.status(400).json({ error: "ids and parentIds require view=index or view=rows without attention" });
      return;
    }
    const inboxArchive = req.query.inboxArchive;
    if (inboxArchive !== undefined && ((inboxArchive !== "include" && inboxArchive !== "archived") || attention)) {
      res.status(400).json({ error: "inboxArchive must be include or archived and cannot be used with attention" });
      return;
    }
    if (inboxArchive && (req.actor.type !== "board" || !req.actor.userId)) {
      res.status(403).json({ error: "inboxArchive requires board authentication" });
      return;
    }
    const hasPlanDocument = parseOptionalBooleanQuery(
      req.query.hasPlanDocument,
    );
    const includeParticipatedTasks = parseOptionalBooleanQuery(req.query.includeParticipatedTasks);
    if (includeParticipatedTasks === null) {
      res.status(400).json({ error: "includeParticipatedTasks must be true or false when provided" });
      return;
    }
    if (includeParticipatedTasks && (req.actor.type !== "board" || !req.actor.userId)) {
      res.status(403).json({ error: "includeParticipatedTasks requires user authentication" });
      return;
    }
    const includeAgentCreatedTasks = parseOptionalBooleanQuery(req.query.includeAgentCreatedTasks);
    if (includeAgentCreatedTasks === null) {
      res.status(400).json({ error: "includeAgentCreatedTasks must be true or false when provided" });
      return;
    }
    const includeLiveDescendantSummary = parseOptionalBooleanQuery(
      req.query.includeLiveDescendantSummary,
    );
    const assigneeAgentFilterRaw = req.query.assigneeAgentId;
    let assigneeAgentId: string | null | undefined;
    const rawUpdatedSince = req.query.updatedSince as string | undefined;
    const rawUpdatedBefore = req.query.updatedBefore as string | undefined;
    const scopeQuery = parseIssueListScopeQueryParam(req.query.scope);
    if (!scopeQuery.ok) {
      res.status(400).json({ error: scopeQuery.error });
      return;
    }

    if (
      assigneeUserFilterRaw === "me" &&
      (!assigneeUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "assigneeUserId=me requires user authentication" });
      return;
    }
    if (
      touchedByUserFilterRaw === "me" &&
      (!touchedByUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "touchedByUserId=me requires user authentication" });
      return;
    }
    if (
      inboxArchivedByUserFilterRaw === "me" &&
      (!inboxArchivedByUserId || req.actor.type !== "board")
    ) {
      res.status(403).json({
        error: "inboxArchivedByUserId=me requires user authentication",
      });
      return;
    }
    if (
      unreadForUserFilterRaw === "me" &&
      (!unreadForUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "unreadForUserId=me requires user authentication" });
      return;
    }
    if (attention !== undefined && attention !== "blocked") {
      res
        .status(400)
        .json({ error: "attention must be 'blocked' when provided" });
      return;
    }
    if (view !== undefined && !["compact", "index", "rows"].includes(view)) {
      res.status(400).json({ error: "view must be compact, index, or rows when provided" });
      return;
    }
    if (
      rawLimit !== undefined &&
      (parsedLimit === null ||
        !Number.isInteger(parsedLimit) ||
        parsedLimit <= 0)
    ) {
      res.status(400).json({
        error: `limit must be a positive integer up to ${ISSUE_LIST_MAX_LIMIT}`,
      });
      return;
    }
    if (
      rawOffset !== undefined &&
      (parsedOffset === null ||
        !Number.isInteger(parsedOffset) ||
        parsedOffset < 0)
    ) {
      res.status(400).json({ error: "offset must be a non-negative integer" });
      return;
    }
    if (sortField !== undefined && sortField !== "updated" && sortField !== "created" && sortField !== "id") {
      res
        .status(400)
        .json({ error: "sortField must be 'updated', 'created', or 'id' when provided" });
      return;
    }
    if (sortDir !== undefined && sortDir !== "asc" && sortDir !== "desc") {
      res
        .status(400)
        .json({ error: "sortDir must be 'asc' or 'desc' when provided" });
      return;
    }
    if (hasPlanDocument === null) {
      res
        .status(400)
        .json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }
    if (includeLiveDescendantSummary === null) {
      res.status(400).json({
        error:
          "includeLiveDescendantSummary must be true or false when provided",
      });
      return;
    }
    if (assigneeAgentFilterRaw !== undefined) {
      if (typeof assigneeAgentFilterRaw !== "string") {
        res
          .status(422)
          .json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
      const normalizedAssigneeAgentFilter = assigneeAgentFilterRaw.trim();
      if (normalizedAssigneeAgentFilter.length === 0) {
        assigneeAgentId = undefined;
      } else if (normalizedAssigneeAgentFilter.toLowerCase() === "null") {
        assigneeAgentId = null;
      } else if (isUuidLike(normalizedAssigneeAgentFilter)) {
        assigneeAgentId = normalizedAssigneeAgentFilter;
      } else {
        res
          .status(422)
          .json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
    }
    if (
      rawUpdatedSince !== undefined &&
      !Number.isFinite(new Date(rawUpdatedSince).getTime())
    ) {
      res.status(400).json({
        error: "updatedSince must be a valid ISO 8601 timestamp when provided",
      });
      return;
    }
    if (
      rawUpdatedBefore !== undefined &&
      !Number.isFinite(new Date(rawUpdatedBefore).getTime())
    ) {
      res.status(400).json({
        error: "updatedBefore must be a valid ISO 8601 timestamp when provided",
      });
      return;
    }
    const uuidQuery = parseIssueListUuidQueryParams(req.query);
    if (!uuidQuery.ok) {
      res.status(422).json({ error: uuidQuery.error });
      return;
    }
    const uuidFilters = uuidQuery.values;
    const channelIds =
      req.query.channel !== undefined
        ? await resolveCanonicalChannelListFilter(
            db,
            req,
            companyId,
            req.query.channel,
          )
        : undefined;
    const kvLabelFilters =
      req.query.kvLabel !== undefined
        ? parseCanonicalKvLabelFilters(req.query.kvLabel)
        : undefined;
    const offset = parsedOffset ?? 0;
    const viewDimension: IssueListViewDimension =
      view === "index" || view === "rows" || view === "compact" ? view : "full";
    const timing = createIssueListTiming({
      view: viewDimension,
      hasIds: Boolean(issueIds?.length),
    });
    const [readCondition, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));

    const listFilters: IssueFilters = {
      issueIds,
      parentIds,
      channelIds,
      kvLabelFilters,
      oneChildPerParent,
      listProjection: view === "index" || view === "rows" ? view : undefined,
      readCondition,
      attention: attention === "blocked" ? "blocked" : undefined,
      status: req.query.status as string | string[] | undefined,
      displayStatus: req.query.displayStatus as string | string[] | undefined,
      scope: scopeQuery.value,
      assigneeAgentId,
      participantAgentId: uuidFilters.participantAgentId,
      assigneeUserId,
      touchedByUserId,
      inboxArchivedByUserId,
      inboxArchive: inboxArchive && req.actor.type === "board" && req.actor.userId
        ? { mode: inboxArchive, userId: req.actor.userId }
        : undefined,
      unreadForUserId,
      readStateForUserId: includeReadState ? getActorInfo(req).actorId : undefined,
      projectId: uuidFilters.projectId,
      workspaceId: uuidFilters.workspaceId,
      executionWorkspaceId: uuidFilters.executionWorkspaceId,
      parentId: uuidFilters.parentId ?? uuidFilters.parentIssueId,
      descendantOf: uuidFilters.descendantOf,
      createdFromIssueId: uuidFilters.createdFromIssueId,
      labelId: uuidFilters.labelId,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" ||
        req.query.includeRoutineExecutions === "1",
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" ||
        req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" ||
        req.query.includePluginOperations === "1",
      includeBlockedBy:
        req.query.includeBlockedBy === "true" ||
        req.query.includeBlockedBy === "1",
      includeBlockedInboxAttention:
        req.query.includeBlockedInboxAttention === "true" ||
        req.query.includeBlockedInboxAttention === "1",
      includeAgentCreatedTasks,
      creationVisibilityUserId: includeParticipatedTasks === true && req.actor.type === "board" ? req.actor.userId : undefined,
      includeLiveDescendantSummary: includeLiveDescendantSummary === true,
      hasPlanDocument,
      q: req.query.q as string | undefined,
      limit,
      offset,
      sortField: sortField === "updated" || sortField === "created" || sortField === "id" ? sortField : undefined,
      afterId: req.query.afterId as string | undefined,
      sortDir: sortDir === "asc" || sortDir === "desc" ? sortDir : undefined,
      updatedSince: rawUpdatedSince,
      updatedBefore: rawUpdatedBefore,
    };
    // readCondition is a Drizzle SQL object with cyclic internal references;
    // actor identity already scopes the coordinator key, so only serializable
    // request filters belong in its normalized query.
    const { readCondition: _readCondition, ...requestKeyFilters } = listFilters;
    const requestKey = issueListRequestKey({
      req,
      companyId,
      normalizedQuery: {
        ...requestKeyFilters,
        view,
      },
    });
    const coordinated = await coordinateIssueListGet({
      req,
      companyId,
      requestKey,
      // The new collection projections must reflect read/archive/undo mutations
      // immediately. Keep in-flight coalescing and ETags, without a stale TTL body.
      allowTtlCache: view === "compact" && !inboxArchive,
      diagnostics: opts.issueListDiagnostics,
      compute: async () => {
        return prepareIssueListForActor(req, companyId, listFilters, view, {
          reportPagination: true,
          canReadCompanyScope,
          timing,
        });
      },
    });

    res.setHeader("X-Paperclip-Request-Cache", coordinated.cacheStatus);
    res.setHeader(
      "Server-Timing",
      timing.header(
        coordinated.response && coordinated.response.kind !== "inbox"
          ? coordinated.response.serverTimingPhases
          : undefined,
      ),
    );
    if (!coordinated.response) {
      const body = {
        error: "Too many concurrent issue-list requests for this actor/client",
        retryAfterSeconds: coordinated.retryAfterSeconds ?? 1,
      };
      res.setHeader("Retry-After", String(body.retryAfterSeconds));
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: "retry",
        bodyBytes: estimatedJsonBytes(body),
        etagOutcome: "none",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      res.status(429).json(body);
      return;
    }

    if (coordinated.response.kind !== "inbox") {
      setIssueListPaginationHeaders(res, coordinated.response.pagination);
    }
    if (coordinated.response.kind === "compact") {
      res.setHeader("Cache-Control", coordinated.response.cacheControl);
      res.setHeader("ETag", coordinated.response.etag);
      const etagMatched = requestMatchesEtag(
        req.header("if-none-match"),
        coordinated.response.etag,
      );
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: coordinated.cacheStatus,
        bodyBytes: etagMatched
          ? 0
          : (coordinated.response.bodyBytes ?? estimatedJsonBytes(coordinated.response.body)),
        etagOutcome: etagMatched ? "not_modified" : "fresh",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      if (etagMatched) {
        res.status(304).end();
        return;
      }
      if (coordinated.response.serializedBody !== undefined) {
        res.type("application/json").send(coordinated.response.serializedBody);
      } else {
        res.json(coordinated.response.body);
      }
      return;
    }

    logIssueListRequest({
      req,
      res,
      companyId,
      requestKey,
      startedAt,
      cacheStatus: coordinated.cacheStatus,
      bodyBytes: estimatedJsonBytes(coordinated.response.body),
      etagOutcome: "none",
      identicalInFlightCount: coordinated.identicalInFlightCount,
    });
    res.json(coordinated.response.body);
  });

  router.get("/companies/:companyId/issues/count", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({
        error: "Task bridge keys cannot use company-wide issue count APIs",
      });
      return;
    }
    const attention = req.query.attention as string | undefined;
    const hasPlanDocument = parseOptionalBooleanQuery(
      req.query.hasPlanDocument,
    );
    if (attention !== "blocked") {
      res
        .status(400)
        .json({ error: "issues/count currently requires attention=blocked" });
      return;
    }
    if (req.query.limit !== undefined || req.query.offset !== undefined) {
      res
        .status(400)
        .json({ error: "issues/count does not accept limit or offset" });
      return;
    }
    if (hasPlanDocument === null) {
      res
        .status(400)
        .json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }

    const countUuidQuery = parseIssueListUuidQueryParams(req.query);
    if (!countUuidQuery.ok) {
      res.status(422).json({ error: countUuidQuery.error });
      return;
    }
    const countUuidFilters = countUuidQuery.values;
    const countScopeQuery = parseIssueListScopeQueryParam(req.query.scope);
    if (!countScopeQuery.ok) {
      res.status(400).json({ error: countScopeQuery.error });
      return;
    }

    const blockedCountFilters = {
      readCondition: await issueReadSqlCondition(db, req.actor),
      attention: "blocked",
      status: req.query.status as string | string[] | undefined,
      displayStatus: req.query.displayStatus as string | string[] | undefined,
      scope: countScopeQuery.value,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: countUuidFilters.participantAgentId,
      assigneeUserId: req.query.assigneeUserId as string | undefined,
      projectId: countUuidFilters.projectId,
      workspaceId: countUuidFilters.workspaceId,
      executionWorkspaceId: countUuidFilters.executionWorkspaceId,
      parentId: countUuidFilters.parentId ?? countUuidFilters.parentIssueId,
      descendantOf: countUuidFilters.descendantOf,
      createdFromIssueId: countUuidFilters.createdFromIssueId,
      labelId: countUuidFilters.labelId,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" ||
        req.query.includeRoutineExecutions === "1",
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" ||
        req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" ||
        req.query.includePluginOperations === "1",
      includeBlockedBy: true,
      includeBlockedInboxAttention: true,
      hasPlanDocument,
      q: req.query.q as string | undefined,
    } as const;

    if (!(await actorCanReadCompanyScope(req, companyId))) {
      const trustResolution =
        req.actor.type === "agent"
          ? await resolveAgentTrustForIssue(
              {
                agentId: req.actor.agentId,
                runId: req.actor.runId,
              },
              companyId,
              null,
            )
          : null;
      if (trustResolution?.kind === "denied") {
        throw forbidden(trustResolution.detail);
      }
      if (trustResolution?.kind === "low_trust_review") {
        const count = await svc.count(companyId, {
          ...blockedCountFilters,
          lowTrustBoundary: trustResolution.boundary,
        });
        res.json({ count });
        return;
      }

      let offset = 0;
      let visibleCount = 0;
      while (true) {
        const rows = await svc.list(companyId, {
          ...blockedCountFilters,
          limit: ISSUE_LIST_MAX_LIMIT,
          offset,
        });
        visibleCount += (await filterIssuesForActor(req, rows)).length;
        if (rows.length < ISSUE_LIST_MAX_LIMIT) break;
        offset += rows.length;
      }
      res.json({ count: visibleCount });
      return;
    }

    const count = await svc.count(companyId, blockedCountFilters);
    res.json({ count });
  });

  router.get("/companies/:companyId/labels", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.listLabels(companyId);
    res.json(result);
  });

  router.post(
    "/companies/:companyId/labels",
    validate(createIssueLabelSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const label = await svc.createLabel(companyId, req.body);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "label.created",
        entityType: "label",
        entityId: label.id,
        details: { name: label.name, color: label.color },
      });
      res.status(201).json(label);
    },
  );

  router.patch(
    "/labels/:labelId",
    validate(updateIssueLabelSchema),
    async (req, res) => {
      const labelId = req.params.labelId as string;
      const existing = await getAccessibleResource(
        req,
        res,
        svc.getLabelById(labelId),
        "Label not found",
      );
      if (!existing) return;
      const updated = await svc.updateLabel(labelId, req.body);
      if (!updated) {
        res.status(404).json({ error: "Label not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: updated.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "label.updated",
        entityType: "label",
        entityId: updated.id,
        details: {
          name: updated.name,
          labelKey: updated.labelKey,
          labelValue: updated.labelValue,
          color: updated.color,
        },
      });
      res.json(updated);
    },
  );

  router.delete("/labels/:labelId", async (req, res) => {
    const labelId = req.params.labelId as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getLabelById(labelId),
      "Label not found",
    );
    if (!existing) return;
    const removed = await svc.deleteLabel(labelId);
    if (!removed) {
      res.status(404).json({ error: "Label not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "label.deleted",
      entityType: "label",
      entityId: removed.id,
      details: { name: removed.name, color: removed.color },
    });
    res.json(removed);
  });

}
