/**
 * Paperclip plugin UI SDK — types for plugin frontend components.
 *
 * Plugin UI bundles import from `@paperclipai/plugin-sdk/ui`.  This subpath
 * provides the bridge hooks, component prop interfaces, and error types that
 * plugin React components use to communicate with the host.
 *
 * Plugin UI bundles are loaded as ES modules into designated extension slots.
 * All communication with the plugin worker goes through the host bridge — plugin
 * components must NOT access host internals or call host APIs directly.
 *
 * @see PLUGIN_SPEC.md §19 — UI Extension Model
 * @see PLUGIN_SPEC.md §19.0.1 — Plugin UI SDK
 * @see PLUGIN_SPEC.md §29.2 — SDK Versioning
 */

import type {
  AnchorHTMLAttributes,
  ReactNode,
  MouseEvent as ReactMouseEvent,
} from "react";
import type {
  PluginBridgeErrorCode,
  PluginLauncherBounds,
  PluginLauncherRenderEnvironment,
} from "@paperclipai/shared";
import type {
  PluginLauncherRenderContextSnapshot,
  PluginModalBoundsRequest,
  PluginRenderCloseEvent,
} from "../protocol.js";

// Re-export PluginBridgeErrorCode for plugin UI authors
export type {
  PluginBridgeErrorCode,
  PluginLauncherBounds,
  PluginLauncherRenderEnvironment,
} from "@paperclipai/shared";
export type {
  PluginLauncherRenderContextSnapshot,
  PluginModalBoundsRequest,
  PluginRenderCloseEvent,
} from "../protocol.js";

// ---------------------------------------------------------------------------
// Bridge error
// ---------------------------------------------------------------------------

/**
 * Structured error returned by the bridge when a UI → worker call fails.
 *
 * Plugin components receive this in `usePluginData()` as the `error` field
 * and may encounter it as a thrown value from `usePluginAction()`.
 *
 * Error codes:
 * - `WORKER_UNAVAILABLE` — plugin worker is not running
 * - `CAPABILITY_DENIED` — plugin lacks the required capability
 * - `INVOCATION_SCOPE_DENIED` — plugin call escaped the invocation company scope
 * - `WORKER_ERROR` — worker returned an error from its handler
 * - `TIMEOUT` — worker did not respond within the configured timeout
 * - `UNKNOWN` — unexpected bridge-level failure
 *
 * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
 */
export interface PluginBridgeError {
  /** Machine-readable error code. */
  code: PluginBridgeErrorCode;
  /** Human-readable error message. */
  message: string;
  /**
   * Original error details from the worker, if available.
   * Only present when `code === "WORKER_ERROR"`.
   */
  details?: unknown;
}

// ---------------------------------------------------------------------------
// Host context available to all plugin components
// ---------------------------------------------------------------------------

/**
 * Read-only host context passed to every plugin component via `useHostContext()`.
 *
 * Plugin components use this to know which company, project, or entity is
 * currently active so they can scope their data requests accordingly.
 *
 * @see PLUGIN_SPEC.md §19 — UI Extension Model
 */
export interface PluginHostContext {
  /** UUID of the currently active company, if any. */
  companyId: string | null;
  /** URL prefix for the current company (e.g. `"my-company"`). */
  companyPrefix: string | null;
  /** UUID of the currently active project, if any. */
  projectId: string | null;
  /** UUID of the current entity (for detail tab contexts), if any. */
  entityId: string | null;
  /** Type of the current entity (e.g. `"issue"`, `"agent"`). */
  entityType: string | null;
  /**
   * UUID of the parent entity when rendering nested slots.
   * For `commentAnnotation` slots this is the issue ID containing the comment.
   */
  parentEntityId?: string | null;
  /** UUID of the current authenticated user. */
  userId: string | null;
  /** Runtime metadata for the host container currently rendering this plugin UI. */
  renderEnvironment?: PluginRenderEnvironmentContext | null;
}

/**
 * Async-capable callback invoked during a host-managed close lifecycle.
 */
export type PluginRenderCloseHandler = (
  event: PluginRenderCloseEvent,
) => void | Promise<void>;

/**
 * Close lifecycle hooks available when the plugin UI is rendered inside a
 * host-managed launcher environment.
 */
export interface PluginRenderCloseLifecycle {
  /** Register a callback before the host closes the current environment. */
  onBeforeClose?(handler: PluginRenderCloseHandler): () => void;
  /** Register a callback after the host closes the current environment. */
  onClose?(handler: PluginRenderCloseHandler): () => void;
}

/**
 * Runtime information about the host container currently rendering a plugin UI.
 */
export interface PluginRenderEnvironmentContext
  extends PluginLauncherRenderContextSnapshot {
  /** Optional host callback for requesting new bounds while a modal is open. */
  requestModalBounds?(request: PluginModalBoundsRequest): Promise<void>;
  /** Optional close lifecycle callbacks for host-managed overlays. */
  closeLifecycle?: PluginRenderCloseLifecycle | null;
}

// ---------------------------------------------------------------------------
// Host navigation
// ---------------------------------------------------------------------------

/**
 * Options for host-managed Paperclip navigation from plugin UI.
 */
export interface HostNavigationOptions {
  /** Replace the current history entry instead of pushing a new one. */
  replace?: boolean;
  /** Optional state forwarded to the host router. */
  state?: unknown;
}

/**
 * Options for `useHostNavigation().linkProps()`.
 */
export interface HostNavigationLinkOptions extends HostNavigationOptions {
  /** Standard anchor target. Non-`_self` targets are not intercepted. */
  target?: AnchorHTMLAttributes<HTMLAnchorElement>["target"];
  /** Standard anchor rel attribute. */
  rel?: AnchorHTMLAttributes<HTMLAnchorElement>["rel"];
}

/**
 * Anchor props returned by `useHostNavigation().linkProps()`.
 *
 * The `href` is always real so browser affordances such as copy-link,
 * modifier-click, middle-click, and open-in-new-tab continue to work.
 */
export interface HostNavigationLinkProps
  extends Pick<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel"> {
  onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Snapshot of the host router location, exposed to plugin UI through
 * `useHostLocation()`. Mirrors the relevant subset of `Location` from
 * `react-router-dom` so plugins can react to URL changes without importing
 * router internals.
 *
 * @see PLUGIN_SPEC.md §19 — UI Extension Model
 */
export interface HostLocation {
  /** Current pathname, e.g. `/PAP/wiki`. */
  pathname: string;
  /** Current search string, e.g. `?tab=config` (includes the leading `?`). */
  search: string;
  /** Current hash, e.g. `#document-plan` (includes the leading `#`). */
  hash: string;
  /** Optional state forwarded by the host router for same-tab SPA navigation. */
  state?: unknown;
}

/**
 * Host-managed navigation helpers for plugin UI.
 */
export interface HostNavigation {
  /**
   * Resolve a Paperclip-internal path using the active company prefix.
   *
   * For example, in company `PAP`, `resolveHref("/wiki")` returns
   * `"/PAP/wiki"`, while `resolveHref("/PAP/wiki")` stays unchanged.
   */
  resolveHref(to: string): string;
  /** Navigate through the host router without reloading the document. */
  navigate(to: string, options?: HostNavigationOptions): void;
  /**
   * Build anchor props for host-managed links.
   *
   * Plain left-clicks are routed through the host SPA router. Browser-native
   * link gestures are left alone because the returned props include a real
   * `href`.
   */
  linkProps(to: string, options?: HostNavigationLinkOptions): HostNavigationLinkProps;
}

// ---------------------------------------------------------------------------
// Slot component prop interfaces
// ---------------------------------------------------------------------------

/**
 * Props passed to a plugin page component.
 *
 * A page is a full-page extension at `/plugins/:pluginId` or `/:company/plugins/:pluginId`.
 *
 * @see PLUGIN_SPEC.md §19.1 — Global Operator Routes
 * @see PLUGIN_SPEC.md §19.2 — Company-Context Routes
 */
export interface PluginPageProps {
  /** The current host context. */
  context: PluginHostContext;
}

/**
 * Props passed to a plugin company settings page component.
 *
 * A company settings page is mounted at
 * `/:companyPrefix/company/settings/:routePath` and always receives the active
 * company id and prefix when available.
 */
export interface PluginCompanySettingsPageProps {
  /** The current host context, including company id and prefix. */
  context: PluginHostContext;
}

/**
 * Props passed to a plugin dashboard widget component.
 *
 * A dashboard widget is rendered as a card or section on the main dashboard.
 *
 * @see PLUGIN_SPEC.md §19.4 — Dashboard Widgets
 */
export interface PluginWidgetProps {
  /** The current host context. */
  context: PluginHostContext;
}

/**
 * Props passed to a plugin detail tab component.
 *
 * A detail tab is rendered as an additional tab on a project, issue, agent,
 * goal, or run detail page.
 *
 * @see PLUGIN_SPEC.md §19.3 — Detail Tabs
 */
export interface PluginDetailTabProps {
  /** The current host context, always including `entityId` and `entityType`. */
  context: PluginHostContext & {
    entityId: string;
    entityType: string;
  };
}

/** A single installed contribution replaces the organization menu. The host
 * reserves the trigger while loading and uses its built-in menu when absent,
 * ambiguous, or on render failure.
 * These values/callbacks are presentation context, never authorization. */
export interface PluginOrganizationSwitcherProps {
  organizationSwitcher: {
    /** Host-local company branding, not an external account/organization label.
     * Plugins resolve external organization identity at their owning service. */
    currentCompany: { name: string; logoUrl: string | null } | null;
    collapsed: boolean;
    open: boolean;
    onOpenChange(open: boolean): void;
    /** Close mobile navigation before leaving the current organization. */
    onNavigate(): void;
    /** Host-owned logout preserves its session/cache invalidation behavior. */
    onSignOut(): void;
    signingOut: boolean;
    /** Render the resolved name inside a width-constrained trigger button.
     * The host handles overflow, hover, keyboard focus, and menu resets. */
    renderTriggerLabel?(name: string): ReactNode;
    renderIcon(name: string, logoUrl: string | null, inMenu: boolean): ReactNode;
  };
}

/**
 * Props passed to a plugin action rendered in the Organization Members page
 * header (e.g., an external workspace invitation action).
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginCompanyMembersHeaderActionProps {
  context: PluginHostContext;
}

/**
 * Props passed to a plugin icon/action rendered in the sidebar footer beside
 * the account menu trigger (e.g., a feedback or channel launcher).
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginSidebarFooterActionProps {
  context: PluginHostContext;
  sidebarFooterAction: {
    variant: "sidebar" | "production";
  };
}

/**
 * Props passed to a plugin menu action rendered inside the sidebar account
 * popover menu (e.g., an external workspace invitation link).
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginSidebarAccountMenuActionProps {
  context: PluginHostContext;
  sidebarAccountMenuAction: {
    variant: "compact" | "production";
    onNavigate(): void;
  };
}

/**
 * Props passed to a plugin metadata element rendered inside the sidebar
 * account popover header beneath the user's name and email (e.g., a build
 * or deployment badge).
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginSidebarAccountMenuHeaderMetaProps {
  context: PluginHostContext;
  sidebarAccountMenuHeaderMeta: {
    menuOpen: boolean;
  };
}

/**
 * Props passed to a plugin component that provides a chat channel setup flow
 * inside the chat endpoint setup wizard.
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginChatSetupMethodProps {
  /** The current host context. */
  context: PluginHostContext;
  /** Generic channel setup state and callbacks provided by the host wizard. */
  chatSetupMethod: {
    /** Chat channel identifier (e.g. `"slack"`). */
    channel: string;
    /** Setup method requested by the host (e.g. `"managed"`). */
    method: string;
    /** Active company ID for the chat endpoint, if any. */
    companyId: string | null;
    /** Chat endpoint currently being configured. */
    endpoint: {
      id: string;
      companyId: string;
      provider: string;
      status: string;
      assignedAgentId: string;
      assignedAgentName: string;
      setup?: Record<string, unknown>;
    };
    /** Optional assigned agent display metadata. */
    agent?: {
      id?: string;
      name?: string;
      avatarUrl?: string | null;
    } | null;
    /** Whether continuing setup is currently disabled by host validation. */
    disabled: boolean;
    /** Whether the setup step may auto-start initial authorization when eligible. */
    autoStart?: boolean;
    /** Whether this flow is reconnecting an existing endpoint. */
    reconnect?: boolean;
    /** Persist any pending host-side setup details before provisioning. */
    saveDetails(): Promise<void>;
    /** Notify the host with an updated chat endpoint snapshot. */
    onSaved(endpoint: unknown): void;
    /** Report whether an asynchronous setup operation is in progress. */
    onBusy(busy: boolean): void;
    /** Exit setup after saving progress. */
    onSaveExit(): void;
    /** Optional callback invoked when the channel connection finishes. */
    onConnected?: () => void;
    /** Optional callback invoked to navigate back in the setup flow. */
    onBack?: () => void;
  };
}

/**
 * Props passed to a plugin banner component rendered inside an onboarding wizard step.
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginOnboardingStepBannerProps {
  /** The current host context. */
  context: PluginHostContext;
  /** Generic onboarding step state and dismiss callback provided by the host wizard. */
  onboardingStepBanner: {
    /** Current onboarding wizard step identifier. */
    step: number;
    /** Active company ID created during onboarding, if any. */
    companyId: string | null;
    /** Whether the host viewport is currently in mobile layout. */
    isMobile: boolean;
    /** Whether the user has already picked a model source on the current step. */
    hasSelectedSource: boolean;
    /** Whether a provisional setup agent has been created for this onboarding flow. */
    hasSetupAgent: boolean;
    /** Whether the agent has already been created in this onboarding flow. */
    hasCreatedAgent: boolean;
    /** Whether the banner has been dismissed for the current company. */
    dismissed: boolean;
    /** Notify the host when the user dismisses the banner. */
    onDismiss(): void;
    /**
     * Optional callback for the plugin banner to report whether it is actively
     * presenting a handoff/blocking state for the current onboarding step.
     */
    onActiveChange?: (active: boolean) => void;
  };
}

/**
 * Trial-blocked banner payload passed inside the `trialBlockedBanner` UI slot.
 */
export interface PluginTrialBlockedBannerProps {
  companyId: string;
  reason: "exhausted" | "work_requires_model" | string;
  canMigrate: boolean;
  onConnectModel: () => void;
  className?: string;
}

/**
 * Props passed to a plugin component registered for the `trialBlockedBanner` UI slot.
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginTrialBlockedBannerSlotProps {
  /** The current host context. */
  context: PluginHostContext;
  /** Generic trial-blocked banner state and callback provided by the host. */
  trialBlockedBanner: PluginTrialBlockedBannerProps;
}

/**
 * Trial gate overlay payload passed inside the `trialGateOverlay` UI slot.
 */
export interface PluginTrialGateOverlayProps {
  companyId: string | null;
  open: boolean;
  reason: "exhausted" | "work_requires_model" | string | null;
  canMigrate: boolean;
  onClose: () => void;
  /**
   * Optional callback invoked before a migration request starts so the host
   * holds the overlay open across racing status updates until the user closes
   * the confirmation screen.
   */
  onMigrationStart?: () => void;
  onMigrated: () => void;
}

/**
 * Props passed to a plugin component registered for the `trialGateOverlay` UI slot.
 *
 * Host context is presentation context, never authorization.
 */
export interface PluginTrialGateOverlaySlotProps {
  /** The current host context. */
  context: PluginHostContext;
  /** Generic trial gate overlay state and callbacks provided by the host. */
  trialGateOverlay: PluginTrialGateOverlayProps;
}

/**
 * Mapping of typed UI extension slot names to their React component prop shapes.
 */
export interface PluginSlotComponentPropsMap {
  page: PluginPageProps;
  companySettingsPage: PluginCompanySettingsPageProps;
  dashboardWidget: PluginWidgetProps;
  detailTab: PluginDetailTabProps;
  sidebar: PluginSidebarProps;
  routeSidebar: PluginRouteSidebarProps;
  projectSidebarItem: PluginProjectSidebarItemProps;
  organizationSwitcher: PluginOrganizationSwitcherProps;
  companyMembersHeaderAction: PluginCompanyMembersHeaderActionProps;
  sidebarFooterAction: PluginSidebarFooterActionProps;
  sidebarAccountMenuAction: PluginSidebarAccountMenuActionProps;
  sidebarAccountMenuHeaderMeta: PluginSidebarAccountMenuHeaderMetaProps;
  chatSetupMethod: PluginChatSetupMethodProps;
  onboardingStepBanner: PluginOnboardingStepBannerProps;
  trialBlockedBanner: PluginTrialBlockedBannerSlotProps;
  trialGateOverlay: PluginTrialGateOverlaySlotProps;
  commentAnnotation: PluginCommentAnnotationProps;
  commentContextMenuItem: PluginCommentContextMenuItemProps;
  settingsPage: PluginSettingsPageProps;
}

/**
 * Props passed to a plugin sidebar component.
 *
 * A sidebar entry adds a link or section to the application sidebar.
 *
 * @see PLUGIN_SPEC.md §19.5 — Sidebar Entries
 */
export interface PluginSidebarProps {
  /** The current host context. */
  context: PluginHostContext;
}

/**
 * Props passed to a plugin route sidebar component.
 *
 * A route sidebar replaces the normal company sidebar while the user is on a
 * matching plugin page route declared with the same `routePath`.
 *
 * @see PLUGIN_SPEC.md §19.5 — Sidebar Entries
 */
export interface PluginRouteSidebarProps {
  /** The current host context. */
  context: PluginHostContext;
}

/**
 * Props passed to a plugin project sidebar item component.
 *
 * A project sidebar item is rendered **once per project** under that project's
 * row in the sidebar Projects list. The host passes the current project's id
 * in `context.entityId` and `context.entityType` is `"project"`.
 *
 * Use this slot to add a link (e.g. "Files", "Linear Sync") that navigates to
 * the project detail with a plugin tab selected: `/projects/:projectRef?tab=plugin:key:slotId`.
 *
 * @see PLUGIN_SPEC.md §19.5.1 — Project sidebar items
 */
export interface PluginProjectSidebarItemProps {
  /** Host context plus entityId (project id) and entityType "project". */
  context: PluginHostContext & {
    entityId: string;
    entityType: "project";
  };
}

/**
 * Props passed to a plugin comment annotation component.
 *
 * A comment annotation is rendered below each individual comment in the
 * issue detail timeline. The host passes the comment ID as `entityId`
 * and `"comment"` as `entityType`, plus the parent issue ID as
 * `parentEntityId` so the plugin can scope data fetches to both.
 *
 * Use this slot to augment comments with parsed file links, sentiment
 * badges, inline actions, or any per-comment metadata.
 *
 * @see PLUGIN_SPEC.md §19.6 — Comment Annotations
 */
export interface PluginCommentAnnotationProps {
  /** Host context with comment and parent issue identifiers. */
  context: PluginHostContext & {
    /** UUID of the comment being annotated. */
    entityId: string;
    /** Always `"comment"` for comment annotation slots. */
    entityType: "comment";
    /** UUID of the parent issue containing this comment. */
    parentEntityId: string;
  };
}

/**
 * Props passed to a plugin comment context menu item component.
 *
 * A comment context menu item is rendered in a "more" dropdown menu on
 * each comment in the issue detail timeline. The host passes the comment
 * ID as `entityId` and `"comment"` as `entityType`, plus the parent
 * issue ID as `parentEntityId`.
 *
 * Use this slot to add per-comment actions such as "Create sub-issue from
 * comment", "Translate", "Flag for review", or any custom plugin action.
 *
 * @see PLUGIN_SPEC.md §19.7 — Comment Context Menu Items
 */
export interface PluginCommentContextMenuItemProps {
  /** Host context with comment and parent issue identifiers. */
  context: PluginHostContext & {
    /** UUID of the comment this menu item acts on. */
    entityId: string;
    /** Always `"comment"` for comment context menu item slots. */
    entityType: "comment";
    /** UUID of the parent issue containing this comment. */
    parentEntityId: string;
  };
}

/**
 * Props passed to a plugin settings page component.
 *
 * Overrides the auto-generated JSON Schema form when the plugin declares
 * a `settingsPage` UI slot. The component is responsible for reading and
 * writing config through the bridge.
 *
 * @see PLUGIN_SPEC.md §19.8 — Plugin Settings UI
 */
export interface PluginSettingsPageProps {
  /** The current host context. */
  context: PluginHostContext;
}

// ---------------------------------------------------------------------------
// usePluginData hook return type
// ---------------------------------------------------------------------------

/**
 * Return value of `usePluginData(key, params)`.
 *
 * Mirrors a standard async data-fetching hook pattern:
 * exactly one of `data` or `error` is non-null at any time (unless `loading`).
 *
 * @template T The type of the data returned by the worker handler
 *
 * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
 */
export interface PluginDataResult<T = unknown> {
  /** The data returned by the worker's `getData` handler. `null` while loading or on error. */
  data: T | null;
  /** `true` while the initial request or a refresh is in flight. */
  loading: boolean;
  /** Bridge error if the request failed. `null` on success or while loading. */
  error: PluginBridgeError | null;
  /**
   * Manually trigger a data refresh.
   * Useful for poll-based updates or post-action refreshes.
   */
  refresh(): void;
}

// ---------------------------------------------------------------------------
// usePluginToast hook types
// ---------------------------------------------------------------------------

export type PluginToastTone = "info" | "success" | "warn" | "error";

export interface PluginToastAction {
  label: string;
  href: string;
}

export interface PluginToastInput {
  id?: string;
  dedupeKey?: string;
  title: string;
  body?: string;
  tone?: PluginToastTone;
  ttlMs?: number;
  action?: PluginToastAction;
}

export type PluginToastFn = (input: PluginToastInput) => string | null;

// ---------------------------------------------------------------------------
// usePluginAction hook return type
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// usePluginStream hook return type
// ---------------------------------------------------------------------------

/**
 * Return value of `usePluginStream<T>(channel)`.
 *
 * Provides a growing array of events pushed from the plugin worker via SSE,
 * plus connection status metadata.
 *
 * @template T The type of each event emitted by the worker
 *
 * @see PLUGIN_SPEC.md §19.8 — Real-Time Streaming
 */
export interface PluginStreamResult<T = unknown> {
  /** All events received so far, in arrival order. */
  events: T[];
  /** The most recently received event, or `null` if none yet. */
  lastEvent: T | null;
  /** `true` while the SSE connection is being established. */
  connecting: boolean;
  /** `true` once the SSE connection is open and receiving events. */
  connected: boolean;
  /** Error if the SSE connection failed or was interrupted. `null` otherwise. */
  error: Error | null;
  /** Close the SSE connection and stop receiving events. */
  close(): void;
}

// ---------------------------------------------------------------------------
// usePluginAction hook return type
// ---------------------------------------------------------------------------

/**
 * Return value of `usePluginAction(key)`.
 *
 * Returns an async function that, when called, sends an action request
 * to the worker's `performAction` handler and returns the result.
 *
 * On failure, the async function throws a `PluginBridgeError`.
 *
 * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
 *
 * @example
 * ```tsx
 * const resync = usePluginAction("resync");
 * <button onClick={() => resync({ companyId }).catch(err => console.error(err))}>
 *   Resync Now
 * </button>
 * ```
 */
export type PluginActionFn = (params?: Record<string, unknown>) => Promise<unknown>;
