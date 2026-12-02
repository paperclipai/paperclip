/** Ordinary API results and replay receipts are not a secret-value channel. */
export function runnerApiRestriction(
  method: string,
  path: string,
): string | null {
  const metadataRead =
    method === "GET" &&
    [
      "/api/agents/me/secrets",
      "/api/companies/{companyId}/secrets/catalog",
    ].includes(path);
  if (
    (/^\/api\/tool-gateway\/sessions(\/|$)/.test(path) && method !== "GET") ||
    /^\/api\/chat-identity-links(\/|$)/.test(path) ||
    /\/chat-endpoints\/\{[^}]+\}\/principals\/\{[^}]+\}\/link(?:-intent)?$/.test(
      path,
    ) ||
    (!metadataRead &&
      (/\/(secrets|setup-secret|secret-proposals|secret-provider-configs|user-secrets|user-secret-definitions|keys|board-api-keys|credentials|setup-token-login-sessions|board-claim|invites|join-requests|gateway-tokens|tokens|token|rotate-secret|terminal-session-token|claim-api-key)(\/|$)/.test(
        path,
      ) ||
        /^\/api\/companies\/\{companyId\}\/exports?(\/|$)/.test(path)))
  ) {
    return "Use the existing credential broker or secure management client: call_api cannot return secret values, manage credentials, or export company credential configuration.";
  }
  return ["GET", "HEAD", "OPTIONS"].includes(method)
    ? null
    : runnerApiMutationRestriction(path);
}

/** Runner-owned transitions cannot be reached by the generic HTTP escape hatch. */
export function runnerApiMutationRestriction(path: string): string | null {
  // This endpoint only records an eligible responding agent's interpretation
  // of a same-task user message. It checks the live run, resolver policy and
  // session under lock, and cannot execute governed approvals or enqueue work.
  if (/^\/api\/issues\/\{[^}]+\}\/interactions\/\{[^}]+\}\/resolve-from-comment$/.test(path)) return null;
  // Recovery selects and revalidates a saved cancelled delivery; it cannot wake arbitrary agents.
  if (/^\/api\/issues\/\{[^}]+\}\/interactions\/\{[^}]+\}\/resume$/.test(path)) return null;
  const issueRoute = /^\/api\/issues\/\{[^}]+\}/.test(path);
  const routineAnnotation =
    /^\/api\/routines\/\{[^}]+\}\/description\/annotations(?:\/\{[^}]+\}(?:\/comments)?)?$/.test(
      path,
    );
  if (
    (!routineAnnotation && /\/(routines|routine-triggers)(\/|$)/.test(path)) ||
    /\/(runtime-commands|runtime-services)\/\{action\}$/.test(path) ||
    /\/(?:tool-gateway|tools)\/runtime-slots\/\{[^}]+\}\/(restart|stop)$/.test(
      path,
    ) ||
    /^\/api\/cases\/\{[^}]+\}\/(automation|automations)\//.test(path) ||
    /\/skills\/\{[^}]+\}\/test-runs(\/|$)/.test(path) ||
    /^\/api\/heartbeat-runs\//.test(path) ||
    /^\/api\/agents\/\{[^}]+\}\/(heartbeat|wakeup|pause|resume|terminate|approve|clear-error|runtime-state)(\/|$)/.test(
      path,
    ) ||
    /^\/api\/(approvals|decisions)\/\{[^}]+\}\/(approve|reject|decide|cancel|dismiss|request-revision|resubmit)$/.test(
      path,
    ) ||
    (issueRoute && /\/queued-comments\/\{[^}]+\}\/steer$/.test(path)) ||
    (issueRoute &&
      /\/(interactions|accepted-plan-decompositions|stalled-review-decision|tree-holds|watchdog|recovery-actions|scheduled-retry|monitor|admin|checkout|release|cancel|resume|wake|run|retry|recover|tree-control)(\/|$)/.test(
        path,
      ))
  ) {
    return "Use the dedicated tools and existing clients: call_api cannot bypass runner lifecycle, execution-control or approval authority";
  }
  return null;
}

/** Reject hidden lifecycle fields before file preparation or HTTP dispatch. */
export function runnerApiBodyRestriction(
  method: string, path: string,
  input: { body?: unknown; files?: readonly unknown[]; contentType?: string; pathParams?: Readonly<Record<string, string>> },
  context: { issueId: string; issueIdentifier?: string | null },
): string | null {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return null;
  const issueRoute = /^\/api\/issues\/\{[^}]+\}/.test(path);
  const guarded = /^\/api\/(issues|agents)\/\{[^}]+\}$/.test(path)
    || (issueRoute && /\/comments$/.test(path));
  const jsonObject = input.body !== null && typeof input.body === "object" && !Array.isArray(input.body);
  const contentType = (input.contentType ?? "application/json").split(";", 1)[0].trim().toLowerCase();
  if (guarded && (input.files?.length || (input.body !== undefined && (!jsonObject || !/^application\/(?:[a-z0-9.-]+\+)?json$/.test(contentType))))) {
    return "Lifecycle-sensitive API updates require an inline JSON object";
  }
  const body = jsonObject ? input.body as Record<string, unknown> : {};
  if (/^\/api\/agents\/\{[^}]+\}$/.test(path) && ["status", "runtimeState"].some(key => Object.hasOwn(body, key))) {
    return "Use dedicated tools for agent execution state changes";
  }
  if (issueRoute && /\/comments$/.test(path) && ["reopen", "resume", "interrupt"].some(key => body[key] === true)) {
    return "API comments cannot change runner execution state";
  }
  if (/^\/api\/issues\/\{[^}]+\}$/.test(path)) {
    const lifecycle = ["status", "workMode", "executionRunId", "checkoutRunId", "executionState", "executionPolicy", "executionAgentNameKey", "executionLockedAt", "completedAt", "cancelledAt", "startedAt", "assigneeAgentId", "assigneeUserId", "blockedByIssueIds", "reopen", "resume", "interrupt"];
    if (lifecycle.some(key => Object.hasOwn(body, key))) return "Use dedicated tools for task lifecycle changes";
    const targets = Object.values(input.pathParams ?? {}).map(id => id.trim().toLowerCase());
    const active = [context.issueId, context.issueIdentifier].filter((id): id is string => Boolean(id)).map(id => id.toLowerCase());
    if (method === "DELETE" && targets.some(id => active.includes(id))) return "The active runner task cannot delete itself";
  }
  return null;
}
