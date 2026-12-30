export const GOOGLE_WORKSPACE_OFFICIAL_SLUG = "google-workspace";
export const GOOGLE_WORKSPACE_CLOSED_BETA_SLUG = "google-workspace-closed-beta";
export const GOOGLE_WORKSPACE_UNIFIED_SLUGS = [
  GOOGLE_WORKSPACE_OFFICIAL_SLUG,
  GOOGLE_WORKSPACE_CLOSED_BETA_SLUG,
] as const;

export function isGoogleWorkspaceUnifiedSlug(slug: unknown): boolean {
  return slug === GOOGLE_WORKSPACE_OFFICIAL_SLUG || slug === GOOGLE_WORKSPACE_CLOSED_BETA_SLUG;
}

export const GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE =
  "This connector is in alpha, you will have to reconnect when the official Paperclip Google Connector is released.";

const WORKSPACE_GROUP_APIS: Record<keyof GoogleWorkspaceServiceSelection, readonly string[]> = {
  gmail: ["Gmail API", "Gmail MCP API"],
  drive: [
    "Google Drive API",
    "Drive MCP API",
    "Google Docs API",
    "Docs MCP API",
    "Google Sheets API",
    "Sheets MCP API",
    "Google Slides API",
    "Slides MCP API",
  ],
  calendar: ["Google Calendar API", "Calendar MCP API"],
};

export function googleWorkspaceApisForSelection(selection: GoogleWorkspaceServiceSelection): string[] {
  return GOOGLE_WORKSPACE_SERVICE_GROUPS.flatMap((group) =>
    selection[group.id] ? [...WORKSPACE_GROUP_APIS[group.id]] : [],
  );
}

export const GOOGLE_WORKSPACE_CONNECTOR_PROFILE_IDS = [
  "gmail.read", "gmail.draft", "gmail.archive", "drive.read", "drive.write", "docs.read", "docs.write",
  "sheets.read", "sheets.write", "slides.read", "slides.write", "calendar.read",
  "calendar.write", "chat.read", "chat.write", "people.read", "workspace-search.read",
  "workspace.all",
] as const;

export type GoogleWorkspaceConnectorProfileId = (typeof GOOGLE_WORKSPACE_CONNECTOR_PROFILE_IDS)[number];

export type GoogleWorkspaceServiceSelection = Partial<Record<"gmail" | "drive" | "calendar", "read" | "write">>;
export const GOOGLE_WORKSPACE_DEFAULT_SELECTION: GoogleWorkspaceServiceSelection = { gmail: "write", drive: "write", calendar: "write" };
export const GOOGLE_WORKSPACE_SERVICE_GROUPS = [
  { id: "gmail", name: "Gmail", brandKey: "gmail", read: ["gmail.read"], write: ["gmail.draft"] },
  { id: "drive", name: "Drive", brandKey: "google-drive", description: "Docs, Sheets, and Slides", read: ["drive.read", "docs.read", "sheets.read", "slides.read"], write: ["drive.write", "docs.write", "sheets.write", "slides.write"] },
  { id: "calendar", name: "Calendar", brandKey: "google-calendar", read: ["calendar.read"], write: ["calendar.write"] },
] as const;

/** Derive resource permissions from closed service groups, never client-supplied scope strings. */
export function googleWorkspaceSelectedScopes(selection: GoogleWorkspaceServiceSelection): string[] {
  return [...new Set(GOOGLE_WORKSPACE_SERVICE_GROUPS.flatMap(group => {
    const access = selection[group.id];
    return access ? [
      ...group[access].flatMap(profile => GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes),
      ...(SELECTION_ADDED_SCOPES[group.id]?.[access] ?? []),
    ] : [];
  }))].sort();
}

/** Keep provider consent inside this request, including a provider's read-only downgrade. */
export function googleWorkspaceEffectiveScopes(requested: readonly string[], granted: readonly string[]): string[] {
  const implies: Record<string, string[]> = {
    documents: ["documents.readonly"], spreadsheets: ["spreadsheets.readonly"],
    presentations: ["presentations.readonly"],
    "calendar.events": ["calendar.events.readonly"],
    "calendar.readonly": ["calendar.calendarlist.readonly", "calendar.events.readonly", "calendar.events.freebusy"],
  };
  const expand = (scopes: readonly string[]) => new Set(scopes.flatMap(scope => [scope, ...(implies[scope.replace("https://www.googleapis.com/auth/", "")] ?? []).map(value => `https://www.googleapis.com/auth/${value}`)]));
  const allowed = expand(requested);
  const effective = [...expand(granted)].filter(scope => allowed.has(scope));
  return effective.filter(scope => !effective.some(broader => broader !== scope && (implies[broader.replace("https://www.googleapis.com/auth/", "")] ?? []).some(value => scope === `https://www.googleapis.com/auth/${value}`))).sort();
}

export function googleWorkspaceSelectionForScopes(scopes: readonly string[]): GoogleWorkspaceServiceSelection {
  const selection: GoogleWorkspaceServiceSelection = {};
  for (const group of GOOGLE_WORKSPACE_SERVICE_GROUPS) {
    const writes = group.write.flatMap(profile => GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes);
    const reads = group.read.flatMap(profile => GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes);
    if (writes.every(scope => scopes.includes(scope))) selection[group.id] = "write";
    else if (reads.some(scope => scopes.includes(scope))) selection[group.id] = "read";
  }
  return selection;
}

export interface GoogleWorkspaceDraftBinding {
  companyId: string;
  connectionId: string;
  actorType: string | null;
  actorId: string | null;
  grantKind: "user" | "agent" | "organization";
  subjectId: string | null;
}

export function googleWorkspaceDraftRequestedScopes(
  value: unknown,
  binding: GoogleWorkspaceDraftBinding,
): string[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const draft = value as Record<string, unknown>;
  if (!binding.actorType || !binding.actorId || draft.version !== 1
    || Object.entries(binding).some(([key, expected]) => draft[key] !== expected)) return null;
  const scopes = draft.requestedScopes;
  const allowed = new Set(GOOGLE_WORKSPACE_SERVICE_GROUPS.flatMap(group =>
    [...group.read, ...group.write].flatMap(profile => GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes)));
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > allowed.size
    || scopes.some(scope => typeof scope !== "string" || !allowed.has(scope))) return null;
  return [...new Set(scopes)].sort();
}

const auth = (scope: string) => `https://www.googleapis.com/auth/${scope}`;

const SELECTION_ADDED_SCOPES: Partial<Record<keyof GoogleWorkspaceServiceSelection, Partial<Record<"read" | "write", readonly string[]>>>> = {
  calendar: { write: [auth("calendar.events.freebusy")] },
};

const SERVICE_PROFILES: Readonly<Record<Exclude<GoogleWorkspaceConnectorProfileId, "workspace.all">, {
  appSlug: string;
  serverUrl: string;
  scopes: readonly string[];
  writeTools: readonly string[];
}>> = {
  "gmail.read": def("gmail", "https://gmailmcp.googleapis.com/mcp/v1", [auth("gmail.readonly")]),
  "gmail.draft": def("gmail", "https://gmailmcp.googleapis.com/mcp/v1", [auth("gmail.readonly"), auth("gmail.compose")], ["create_draft"]),
  "gmail.archive": def("gmail", "https://gmailmcp.googleapis.com/mcp/v1", [auth("gmail.readonly"), auth("gmail.modify")], ["unlabel_thread"]),
  "drive.read": def("google-drive", "https://drivemcp.googleapis.com/mcp/v1", [auth("drive.readonly")]),
  "drive.write": def("google-drive", "https://drivemcp.googleapis.com/mcp/v1", [auth("drive.readonly"), auth("drive.file")], ["copy_file", "create_file"]),
  "docs.read": def("google-docs", "https://docsmcp.googleapis.com/mcp/v1", [auth("documents.readonly")]),
  "docs.write": def("google-docs", "https://docsmcp.googleapis.com/mcp/v1", [auth("documents")], ["update_doc"]),
  "sheets.read": def("google-sheets", "https://sheetsmcp.googleapis.com/mcp/v1", [auth("spreadsheets.readonly")]),
  "sheets.write": def("google-sheets", "https://sheetsmcp.googleapis.com/mcp/v1", [auth("spreadsheets")], ["update_spreadsheet", "update_values", "update_formulas", "insert_dimension"]),
  "slides.read": def("google-slides", "https://slidesmcp.googleapis.com/mcp/v1", [auth("presentations.readonly")]),
  "slides.write": def("google-slides", "https://slidesmcp.googleapis.com/mcp/v1", [auth("presentations")], ["update_presentation"]),
  "calendar.read": def("google-calendar", "https://calendarmcp.googleapis.com/mcp/v1", [auth("calendar.calendarlist.readonly"), auth("calendar.events.freebusy"), auth("calendar.events.readonly")]),
  "calendar.write": def("google-calendar", "https://calendarmcp.googleapis.com/mcp/v1", [auth("calendar.calendarlist.readonly"), auth("calendar.events")], ["create_event", "update_event", "delete_event", "respond_to_event"]),
  "chat.read": def("google-chat", "https://chatmcp.googleapis.com/mcp/v1", [auth("chat.spaces.readonly"), auth("chat.messages.readonly")]),
  "chat.write": def("google-chat", "https://chatmcp.googleapis.com/mcp/v1", [auth("chat.spaces.readonly"), auth("chat.messages.readonly"), auth("chat.messages.create")], ["send_message"]),
  "people.read": def("google-people", "https://people.googleapis.com/mcp/v1", [auth("directory.readonly"), auth("userinfo.profile"), auth("contacts.readonly")]),
  "workspace-search.read": def("google-workspace-search", "https://workspacemcp.googleapis.com/mcp/v1", [auth("gmail.readonly"), auth("drive.readonly"), auth("calendar.readonly"), auth("chat.messages.readonly")]),
};

export const GOOGLE_WORKSPACE_SUBMITTED_SCOPES: readonly string[] = Object.freeze([
  "gmail.readonly", "gmail.compose",
  "drive.readonly", "drive.file",
  "documents.readonly", "documents",
  "spreadsheets.readonly", "spreadsheets",
  "presentations.readonly", "presentations",
  "calendar.calendarlist.readonly", "calendar.events.readonly", "calendar.events.freebusy", "calendar.events",
].map(auth));

/** One consent request, containing only scopes already reviewed for our services. */
export const GOOGLE_WORKSPACE_CONNECTOR_PROFILES = {
  ...SERVICE_PROFILES,
  "workspace.all": def("google-workspace", "https://workspacemcp.googleapis.com/mcp/v1", GOOGLE_WORKSPACE_SUBMITTED_SCOPES),
};

export function googleWorkspaceProfileWithinSubmittedScopes(profile: GoogleWorkspaceConnectorProfileId): boolean {
  return GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes.every((scope) => GOOGLE_WORKSPACE_SUBMITTED_SCOPES.includes(scope));
}

export const GOOGLE_WORKSPACE_SERVICES = {
  gmail: "gmail.draft", drive: "drive.write", docs: "docs.write", sheets: "sheets.write",
  slides: "slides.write", calendar: "calendar.write", chat: "chat.write",
  people: "people.read", search: "workspace-search.read",
} as const;
export type GoogleWorkspaceService = keyof typeof GOOGLE_WORKSPACE_SERVICES;

export type GoogleWorkspaceToolTransport = "google_mcp" | "paperclip_rest";

/**
 * Every service runs on Google's MCP servers. `paperclip_rest` remains in the
 * type only for an internal build that enables it at build time (remediation
 * G-3, PAP-59): the server's REST transport policy
 * (`google-workspace-rest-transport-policy.ts`) fails closed, so this constant
 * alone can never select the REST fallback at runtime — mutating or removing
 * an entry still routes to Google's MCP. Flipping the policy is a reviewed
 * code change, not an environment variable, instance setting or database row.
 */
export const GOOGLE_WORKSPACE_TOOL_TRANSPORT: Record<GoogleWorkspaceService, GoogleWorkspaceToolTransport> = {
  gmail: "google_mcp", drive: "google_mcp", docs: "google_mcp", sheets: "google_mcp",
  slides: "google_mcp", calendar: "google_mcp", chat: "google_mcp",
  people: "google_mcp", search: "google_mcp",
};

// Each inner group is a set of authorization alternatives; every group is required.
// Keep the reviewed tool allowlist closed, even when upstream adds tools.
const one = (...scopes: string[]) => [scopes.map(auth)];
const toolScopes: Record<GoogleWorkspaceService, Record<string, string[][]>> = {
  gmail: Object.fromEntries([
    ...["get_message", "get_thread", "get_draft", "list_drafts", "list_labels", "search_threads", "list_threads", "search_messages"]
      .map((name) => [name, one("gmail.readonly")]),
    ["create_draft", one("gmail.compose")],
  ]),
  drive: Object.fromEntries([
    ...["download_file_content", "get_file_metadata", "get_file_permissions", "list_recent_files", "read_file_content", "search_files"]
      .map((name) => [name, one("drive.readonly")]),
    ...["copy_file", "create_file"].map((name) => [name, one("drive.file")]),
  ]),
  docs: { read_doc: one("documents.readonly", "documents"), update_doc: one("documents") },
  sheets: Object.fromEntries([
    ...["get_values", "get_spreadsheet"].map((name) => [name, one("spreadsheets.readonly", "spreadsheets")]),
    ...["update_spreadsheet", "update_values", "update_formulas", "insert_dimension"].map((name) => [name, one("spreadsheets")]),
  ]),
  slides: { read_presentation: one("presentations.readonly", "presentations"), update_presentation: one("presentations") },
  calendar: Object.fromEntries([
    ["list_calendars", one("calendar.calendarlist.readonly", "calendar.readonly")],
    ...["get_event", "list_events", "search_events"].map((name) => [name, one("calendar.events.readonly", "calendar.events", "calendar.readonly")]),
    ["suggest_time", one("calendar.events.freebusy", "calendar.events", "calendar.readonly")],
    ...["create_event", "update_event", "delete_event", "respond_to_event"].map((name) => [name, one("calendar.events")]),
  ]),
  chat: {
    search_conversations: one("chat.spaces.readonly"),
    list_messages: one("chat.messages.readonly"), search_messages: one("chat.messages.readonly"),
    send_message: one("chat.messages.create"),
  },
  people: {
    search_directory_people: one("directory.readonly"), search_contacts: one("contacts.readonly"),
    get_user_profile: one("userinfo.profile"),
  },
  search: { search_corpus: SERVICE_PROFILES["workspace-search.read"].scopes.map((scope) => [scope]) },
};

export function googleWorkspaceToolName(service: GoogleWorkspaceService, upstreamName: string): string {
  return `${service}__${upstreamName}`;
}

/** The endpoint is derived from a closed registry, never provider annotations or caller input. */
export function googleWorkspaceToolTarget(name: string) {
  const separator = name.indexOf("__");
  const service = name.slice(0, separator) as GoogleWorkspaceService;
  if (separator < 1 || !Object.hasOwn(GOOGLE_WORKSPACE_SERVICES, service)) return null;
  const upstreamName = name.slice(separator + 2);
  const leaf = (upstreamName.split(/[.:/]/).pop() ?? upstreamName)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
  if (!Object.hasOwn(toolScopes[service], leaf)) return null;
  const profile = SERVICE_PROFILES[GOOGLE_WORKSPACE_SERVICES[service]];
  return { service, upstreamName, leaf, serverUrl: profile.serverUrl, appSlug: profile.appSlug,
    requiredScopes: toolScopes[service][leaf]!, write: profile.writeTools.some((tool) => tool === leaf),
    transport: GOOGLE_WORKSPACE_TOOL_TRANSPORT[service] };
}

const GOOGLE_WORKSPACE_SERVICE_TITLES: Record<GoogleWorkspaceService, string> = {
  gmail: "Gmail", drive: "Drive", docs: "Docs", sheets: "Sheets", slides: "Slides",
  calendar: "Calendar", chat: "Chat", people: "People", search: "Workspace search",
};

export function googleWorkspaceToolTitle(name: string, title?: string | null): string | null {
  const target = googleWorkspaceToolTarget(name);
  const given = title?.trim() || null;
  if (!target) return given;
  const service = GOOGLE_WORKSPACE_SERVICE_TITLES[target.service];
  if (given?.startsWith(`${service}: `)) return given;
  const leaf = target.leaf.replace(/_/g, " ");
  return `${service}: ${given ?? leaf.charAt(0).toUpperCase() + leaf.slice(1)}`;
}

export function googleWorkspaceServiceToolNames(service: GoogleWorkspaceService): string[] {
  return Object.keys(toolScopes[service]);
}

export function isGoogleWorkspaceToolGranted(name: string, scopes: readonly string[]): boolean {
  const target = googleWorkspaceToolTarget(name);
  return Boolean(target && target.requiredScopes.every((alternatives) => alternatives.some((scope) => scopes.includes(scope))));
}

export function googleWorkspaceSubmittedScopesIn(scopes: readonly string[]): string[] {
  return [...new Set(scopes.filter((scope) => GOOGLE_WORKSPACE_SUBMITTED_SCOPES.includes(scope)))];
}

export function isGoogleWorkspaceScopeGrant(scopes: readonly string[]): boolean {
  return scopes.length > 0 && scopes.every((scope) => GOOGLE_WORKSPACE_SUBMITTED_SCOPES.includes(scope));
}

export function googleWorkspaceServiceGranted(service: GoogleWorkspaceService, scopes: readonly string[]): boolean {
  return Object.keys(toolScopes[service]).some((name) => isGoogleWorkspaceToolGranted(googleWorkspaceToolName(service, name), scopes));
}

/** Requested scopes and connection-wide defaults are never evidence of consent. */
export function googleWorkspaceGrantedScopes(grant: { providerTenant?: unknown } | null): string[] {
  const tenant = grant?.providerTenant as { oauth?: { scopes?: unknown; scopeSource?: unknown } } | undefined;
  const oauth = tenant?.oauth;
  if (oauth?.scopeSource === "requested_fallback" || !Array.isArray(oauth?.scopes)) return [];
  return oauth.scopes.filter((scope): scope is string => typeof scope === "string");
}

export function isGoogleWorkspaceConnectorProfileId(value: string): value is GoogleWorkspaceConnectorProfileId {
  return Object.prototype.hasOwnProperty.call(GOOGLE_WORKSPACE_CONNECTOR_PROFILES, value);
}

export const GOOGLE_WORKSPACE_APP_SLUGS: readonly string[] = Object.freeze([
  ...new Set([
    ...Object.values(GOOGLE_WORKSPACE_CONNECTOR_PROFILES).map((profile) => profile.appSlug),
    GOOGLE_WORKSPACE_CLOSED_BETA_SLUG,
  ]),
]);

export function isGoogleWorkspaceSourceTemplateKey(key: unknown): boolean {
  return typeof key === "string" && GOOGLE_WORKSPACE_APP_SLUGS.includes(key);
}

function asConfigRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function isGoogleWorkspaceConnectionConfig(config: unknown, transportConfig?: unknown, applicationMetadata?: unknown): boolean {
  const record = asConfigRecord(config);
  const metadata = asConfigRecord(applicationMetadata);
  const key = record.sourceTemplateKey ?? asConfigRecord(transportConfig).sourceTemplateKey ?? metadata.sourceTemplateKey ?? metadata.source;
  if (isGoogleWorkspaceSourceTemplateKey(key)) return true;
  const profile = asConfigRecord(record.oauth).connectorProfile;
  return typeof profile === "string" && isGoogleWorkspaceConnectorProfileId(profile);
}

function def(appSlug: string, serverUrl: string, scopes: readonly string[], writeTools: readonly string[] = []) {
  return { appSlug, serverUrl, scopes, writeTools };
}
