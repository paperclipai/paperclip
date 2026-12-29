/**
 * Web Storage keys that describe this device, not an account: display
 * preferences, consent, a sign-in in progress and cross-tab coordination.
 * Sign-out and an account switch keep them and clear every other key
 * (`account-browser-data.ts`).
 *
 * Each owner module reads its key from here instead of writing the literal,
 * so a rename here is a rename everywhere. A key that is not listed is treated
 * as account data. Keys ending in a separator are prefixes.
 */
export const DEVICE_STORAGE_KEYS = {
  // Kept across sign-in so an invite opened while signed out can be accepted.
  pendingInviteToken: "paperclip:pending-invite-token",
  cloudSignInAttempt: "paperclip.cloud-sign-in-attempt",
  chunkLoadReloadAt: "paperclip:chunk-load-reload-at",
  chunkLoadReloadAttempts: "paperclip:chunk-load-reload-attempts",
  sharedPollPrefix: "paperclip:shared-poll:",
  legacyUi: "paperclip.legacy-ui",
  experimentalDecChatLayout: "paperclip.experimental-dec-chat-layout",
  experimentalMinichat: "paperclip.experimental-minichat",
  experimentalProjectBasedChats: "paperclip.experimental-project-based-chats",
  theme: "paperclip.theme",
  analyticsConsent: "paperclip.analyticsConsent",
  // This browser's sign-in to a local board as the operator of this computer.
  localOperatorToken: "paperclip.localOperatorToken",
  sidebarWidth: "paperclip.sidebar.width",
  coordinatorSidebarWidth: "paperclip.coordinator.sidebar-width",
  panelVisible: "paperclip:panel-visible",
  skillFolderRailWidth: "paperclip.skills.folderRail.width",
  recordDetailDrawerWidth: "paperclip.records.detailDrawer.width",
  artifactsLayout: "paperclip.artifacts.layout",
  diffLineWrap: "paperclip.diff-line-wrap",
  skillStudioPaneSizes: "skillStudio.paneSizes",
  taskDetailPropertiesPaneWidth: "taskChatRedesign.taskDetailPropertiesPaneWidth",
  designSandbox: "paperclip.design-proposals.sandbox",
  designSandboxSidebarWidth: "paperclip.design-proposals.sandbox.sidebar-width",
  designSidebarWidth: "paperclip.design-proposal.sidebar-width",
  designPropertiesPaneWidth: "paperclip.design-proposal.properties-pane-width",
  outageSimulator: "paperclipSimulateOutage",
  selectionDebug: "paperclipDebugSelection",
} as const;
