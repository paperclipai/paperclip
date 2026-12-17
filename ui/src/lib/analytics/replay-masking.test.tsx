// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ConnectionGrant, DocumentRevision } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountQuotaPanels } from "@/components/AccountQuotaPanels";
import { AgentSetupPrompt } from "@/components/AgentSetupPrompt";
import { AiConnectionAccountControls } from "@/components/ai-connections/AiConnectionAccountControls";
import { AiConnectionIdentity } from "@/components/ai-connections/AiConnectionIdentity";
import { AiConnectionPicker } from "@/components/ai-connections/AiConnectionPicker";
import { AiConnectionPoolRunDetails } from "@/components/ai-connections/AiConnectionPoolRunDetails";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import { CopyField } from "@/components/routine-triggers/WebhookFields";
import { RunInvocationCard } from "@/components/run-log/RunDetails";
import { ChatConversationList } from "@/pages/apps/chat/ChatConversationList";
import { VoiceTranscript } from "@/components/voice/VoiceTranscript";
import { RunTranscriptView } from "@/components/transcript/RunTranscriptView";
import { IssueQuicklookCard } from "@/components/IssueLinkQuicklook";
import { ArtifactPreview } from "@/components/artifacts/ArtifactCard";
import { DocumentCard } from "@/components/artifacts/RichArtifactCards";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";
import { InlineEditor } from "@/components/InlineEditor";
import { IssueRow } from "@/components/IssueRow";
import { IssueSiblingNavigation } from "@/components/IssueSiblingNavigation";
import { KanbanBoard } from "@/components/KanbanBoard";
import { RecentTaskNavItem } from "@/components/RecentTaskNavItem";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordMediaPreviewDialog } from "@/components/records/RecordMediaPreviewDialog";
import { RecordActiveFiltersRow } from "@/components/records/RecordPrimitives";
import { RecordTableView } from "@/components/records/RecordTableView";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  Issue,
  RecordColumn,
  RequestDecisionViewInteraction,
} from "@paperclipai/shared";
import * as CompanyContext from "@/context/CompanyContext";
import { SidebarProvider } from "@/context/SidebarContext";
import { ThemeProvider } from "@/context/ThemeContext";
import * as MarkdownPlainText from "@/lib/markdown-plain-text";
import { buildPostHogInitOptions } from "./product-analytics";
import {
  ANALYTICS_MASK_CLASS,
  ANALYTICS_MASK_TEXT_SELECTOR,
  ANALYTICS_NO_CAPTURE_CLASS,
  ANALYTICS_WORK_CONTENT_CLASS,
  REPLAY_WORK_CONTENT_ATTRIBUTE,
  maskReplayText,
  workContentClassForCompany,
} from "./privacy";
import { isBlockedFromReplay, recordedTextOf as recordedTextOfWith, replayLeaks, stars } from "./replay-recording.test-utils";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const UI_SRC = join(import.meta.dirname, "../..");

const options = buildPostHogInitOptions(
  { token: "t", apiHost: "/_ph", uiHost: null, environment: "production", stackId: "s", replayEnabled: true },
  "acme.paperclip.app",
);

function recordedText(node: Text): string {
  const parent = node.parentElement;
  const masked = parent?.closest(options.session_recording.maskTextSelector) != null;
  // Like rrweb: text inside the selector goes through `maskTextFn`.
  return masked ? options.session_recording.maskTextFn(node.data, parent) : node.data;
}

// Through the options PostHog gets, so these cases also cover that wiring.
const recordedTextOf = (html: string, text: string) => recordedTextOfWith(html, text, recordedText);

function renderTaskPreview(description: string): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <IssueQuicklookCard
        issue={{
          id: "task-1", companyId: "co-1", title: "Review access", status: "todo",
          priority: "medium", updatedAt: new Date(0), description,
        }}
        linkTo="/ACME/issues/ACME-1"
      />
    </MemoryRouter>,
  );
}

/**
 * Work content: masked unless the company holds no Google or Slack data
 * (`ANALYTICS_WORK_CONTENT_CLASS`). Task descriptions, document bodies and
 * artifact contents.
 */
const WORK_CONTENT_SURFACES: Array<{ file: string; content: string }> = [
  { file: "components/IssueLinkQuicklook.tsx", content: "data-slot=\"task-preview-description\"" },
  { file: "components/task-side-panel/TaskAttachmentPanel.tsx", content: "File is empty." },
  { file: "components/artifacts/RichArtifactCards.tsx", content: "<PatchLines text={body} />" },
  { file: "components/artifacts/RichArtifactCards.tsx", content: "<ReactMarkdown" },
  { file: "components/artifacts/RichArtifactCards.tsx", content: "{columns.map(" },
  { file: "components/FileViewerSheet.tsx", content: "{lines.map(" },
];

const MASKED_SURFACES: Array<{ file: string; content: string }> = [
  // The server strips hyphens and underscores from this text and cuts it at
  // 280 characters, so the board cannot find a credential in it.
  { file: "components/artifacts/ArtifactCard.tsx", content: "{preview}" },
  { file: "components/LinkPreview.tsx", content: "{preview.title}" },
  { file: "components/LinkPreview.tsx", content: "{target.canonicalUrl}" },
  { file: "components/ExternalObjectPill.tsx", content: "{valueLabel}" },
  { file: "components/ExternalObjectPill.tsx", content: "{labelText}" },
  { file: "components/issue-properties/external-object-rows.tsx", content: "{displayKey}</span>" },
  { file: "components/issue-properties/external-object-rows.tsx", content: "{value}</span>" },
  { file: "components/IssueRelatedWorkPanel.tsx", content: "{pill.displayTitle}" },
  { file: "components/EmailMessageCard.tsx", content: "{message.subject" },
  { file: "components/EmailTaskActivity.tsx", content: "{p.request.subject" },
  { file: "pages/apps/Browse.tsx", content: "{accountName}\n          </button>" },
  { file: "pages/apps/Browse.tsx", content: "{connectionToRemove?.accountName" },
  { file: "pages/apps/Browse.tsx", content: "“{connection.name}”" },
  { file: "pages/apps/Connections.tsx", content: ">{row.displayName}</span>" },
  { file: "pages/apps/AppDetail.tsx", content: "<h1 className={cn(\"text-xl font-semibold\", ANALYTICS_MASK_CLASS)}>{appName}" },
  { file: "pages/apps/AppDetail.tsx", content: "<h1 className={cn(\"truncate text-2xl leading-8 font-semibold tracking-tight text-foreground\", ANALYTICS_MASK_CLASS)}>{appName}" },
  { file: "components/AppConnectionSidebar.tsx", content: "{appName}</span>" },
  { file: "features/connections/ConnectionChoiceList.tsx", content: ">{choice.name}</span>" },
  { file: "features/connections/ConnectionIntentInteractionBody.tsx", content: "${accessRequest.connectionName}" },
  { file: "features/connections/ConnectionIntentInteractionBody.tsx", content: "“{accessRequest.connectionName}”" },
  { file: "features/connections/ConnectionIntentInteractionBody.tsx", content: "{repair.connection.name} is ready." },
  { file: "features/connections/ConnectionIntentInteractionBody.tsx", content: "must reconnect ${repair.connection.name}" },
  { file: "pages/apps/app-detail/IdentitiesSection.tsx", content: "<span className={ANALYTICS_MASK_CLASS}>@{github.login}</span>" },
  { file: "pages/apps/app-detail/IdentitiesSection.tsx", content: "@{github.login}\n" },
  { file: "pages/apps/app-detail/IdentitiesSection.tsx", content: "<Identity name={connectedName}" },
  { file: "pages/apps/app-detail/IdentitiesSection.tsx", content: "<AlertDialogTitle className={ANALYTICS_MASK_CLASS}>{title}" },
  { file: "pages/apps/AggregatorAppManager.tsx", content: "{account.alias ||" },
  { file: "pages/apps/AggregatorAppManager.tsx", content: "“{connection.name}”" },
  { file: "pages/apps/ComposioAppManager.tsx", content: "{account.alias ||" },
  { file: "pages/apps/ComposioAppManager.tsx", content: "“{connection.name}”" },
  { file: "pages/apps/TailscaleConnector.tsx", content: "{connected.map(connection => connection.name)" },
  { file: "pages/apps/TailscaleConnector.tsx", content: "{connection.name}</p>" },
  { file: "pages/apps/TailscaleConnector.tsx", content: "<span className={ANALYTICS_MASK_CLASS}>{connection.name}</span></Button>\n" },
  { file: "pages/apps/TailscaleConnector.tsx", content: "<span className={ANALYTICS_MASK_CLASS}>{connection.name}</span></Button>}" },
  { file: "pages/apps/ArcadeDiscoverySetup.tsx", content: "“{connection.name}”" },
  { file: "pages/apps/ExecutorManagementSetup.tsx", content: "“{connection.name}”" },
  { file: "pages/apps/AggregatorConnectDialog.tsx", content: "{existing.map(" },
  { file: "pages/apps/app-detail/ConnectedAggregatorApps.tsx", content: "{accounts[0].alias}" },
  { file: "pages/apps/chat/GitHubBotConfiguration.tsx", content: "@{person.login}</p>" },
  { file: "pages/apps/chat/GitHubBotConfiguration.tsx", content: "`@${candidate.login} is already listed" },
  { file: "pages/apps/chat/GitHubChatSetup.tsx", content: "{legacyIdentity?.login}" },
  { file: "pages/apps/chat/GitHubChatSetup.tsx", content: "{state.identity.login}" },
  { file: "pages/apps/chat/GitHubChatSetup.tsx", content: "{account.login ?? account.name}" },
  { file: "pages/apps/chat/GitHubChatSetup.tsx", content: "{legacyIdentity.login}" },
  { file: "pages/apps/chat/GitHubChatSetup.tsx", content: "{knownOrganizations.map(" },
  { file: "pages/AgentDetail.tsx", content: "{person?.user?.name ?? person?.user?.email" },
  { file: "pages/AgentDetail.tsx", content: "{responsibleUserName ?? responsibleUserLabel(null)}" },
  { file: "pages/AgentToolsTab.tsx", content: "{connection.name}</span>" },
  { file: "pages/AgentToolsTab.tsx", content: "{connectionNameById.get(tool.connectionId) ?? \"—\"}" },
  { file: "pages/tools/connection-dialogs.tsx", content: "<span className={ANALYTICS_MASK_CLASS}>{connection.name}</span></DialogTitle>" },
  { file: "pages/tools/AuditTab.tsx", content: "{connectionName}\n" },
  { file: "pages/tools/profiles/ProfileDetail.tsx", content: "{tool.applicationName ?? tool.connectionName" },
  { file: "features/connections/ConnectionInstructions.tsx", content: "{connection.name}</Link>" },
  { file: "components/decision-models/DecisionHistory.tsx", content: "{row.connectionName ??" },
  { file: "components/IssueThreadInteractionCard.tsx", content: "<span className={ANALYTICS_MASK_CLASS}>{connectionName}</span>" },
  { file: "components/ai-connections/AiConnectionField.tsx", content: "For you: ${pendingAccount" },
  { file: "components/ai-connections/AiConnectionField.tsx", content: "{compatiblePools.map(" },
  { file: "components/ai-connections/AiConnectionPoolConnector.tsx", content: "{account?.name ?? \"Connection unavailable\"}" },
  { file: "components/ai-connections/AiConnectionPoolConnector.tsx", content: "{account.name}</span>" },
  { file: "components/ai-connections/AiConnectionPoolConnector.tsx", content: "Remove {draft.name}?" },
  { file: "components/TailscaleSshMachine.tsx", content: "{connected.map(connection => <option" },
  { file: "features/connections/ConnectionInstructions.tsx", content: "{value.text}</p>" },
  { file: "features/connections/ConnectionInstructions.tsx", content: "{connection.agentInstructions!.text}</p>" },
  { file: "pages/AgentDetail.tsx", content: "{run.stderrExcerpt}</pre>" },
  { file: "pages/AgentDetail.tsx", content: "{run.stdoutExcerpt}</pre>" },
  { file: "pages/ExecutionWorkspaceDetail.tsx", content: "{operation.stderrExcerpt}</div>" },
  { file: "pages/ExecutionWorkspaceDetail.tsx", content: "{operation.stdoutExcerpt}</div>" },
  { file: "components/RunnerInspector.tsx", content: "<Search className=\"absolute left-2.5" },
  { file: "pages/apps/chat/GitHubConnectionComplete.tsx", content: "{endpoint.providerAccountLabel}\n" },
  { file: "components/chat/AgentChannelsPanel.tsx", content: "{endpoint.botLabel ??" },
  { file: "pages/apps/Connections.tsx", content: "<table className=\"w-full text-sm\">" },
  { file: "components/skill-studio/SkillSourceConnectionRepair.tsx", content: "<RadioCardGroup ariaLabel=\"GitHub connection\"" },
  { file: "pages/apps/app-detail/IdentitiesSection.tsx", content: "{grantAccountLabel(grant)}" },
  { file: "pages/apps/chat/slack/ManagedSlackSetup.tsx", content: "{workspaces[0]!.workspaceName}" },
  { file: "pages/apps/chat/slack/ManagedSlackSetup.tsx", content: "<SelectValue" },
  { file: "pages/apps/chat/slack/ManagedSlackSetup.tsx", content: "{workspace.workspaceName}" },
  { file: "pages/apps/chat/ChatEndpointDetail.tsx", content: "{resource.label}" },
  { file: "pages/apps/chat/ChatEndpointDetail.tsx", content: "{link.paperclipUserLabel ?? link.externalLabel}</p>" },
  { file: "pages/apps/chat/ChatConversationList.tsx", content: "{conversationDestination(row, provider)}" },
  { file: "pages/apps/chat/ChatConversationList.tsx", content: "{row.externalLabel}" },
  { file: "pages/apps/chat/ChatIdentityConfirm.tsx", content: "Future messages from {identity.externalLabel}" },
  { file: "pages/apps/chat/ChatIdentityConfirm.tsx", content: "{identity.externalDetail ?" },
  { file: "pages/apps/chat/SlackIdentityStep.tsx", content: "{identity.externalLabel}</p>" },
  { file: "components/AccountQuotaPanels.tsx", content: "{account.accountLabel ?? \"Subscription account\"}" },
  { file: "components/ai-connections/AiConnectionAccountDetails.tsx", content: "{accountLabel ?? \"Not available\"}" },
  { file: "components/ai-connections/AiConnectionAccountDetails.tsx", content: "{identity.data?.organizationLabel ??" },
  { file: "components/ai-connections/AiConnectionAccountControls.tsx", content: "` · ${account.accountLabel}`" },
  { file: "components/ai-connections/AiConnectionIdentity.tsx", content: "` · ${connection.accountLabel}`" },
  { file: "components/ai-connections/AiConnectionPoolRunDetails.tsx", content: "Task-pinned pool account · {account?.accountName" },
  { file: "components/AdapterLoginChrome.tsx", content: "{login?.accountLabel ?? provider} is signed in." },
  { file: "components/chat/ExternallyConnectedTaskBanner.tsx", content: "{binding.externalLabel} ·" },
  { file: "pages/apps/chat/ChatEndpointDetail.tsx", content: "Confirm {confirmationFor" },
  { file: "components/ai-connections/AiConnectionSelect.tsx", content: "{label ?? aiConnectionDisplayLabel(connection)}" },
  { file: "components/voice/SpekoCallHistory.tsx", content: "{report.transcript.map(" },
  { file: "components/AttentionQueueRow.tsx", content: "{detailLine}" },
  { file: "components/AttentionObligationEvidence.tsx", content: "{attentionEvidenceLabel(item, entry)}" },
  { file: "components/coordinator/NeedsYouCardKit.tsx", content: "{children}</p>" },
  { file: "components/coordinator/NeedsYouCardParts.tsx", content: "{receipt.reason}" },
  { file: "components/coordinator/CoordinatorDecisionReceipt.tsx", content: "Reason: {item.reason}" },
  { file: "components/coordinator/CoordinatorDecisionReceipt.tsx", content: "{decisionHistoryHeadline(item, userLabelMap)}" },
  { file: "components/coordinator/CoordinatorNeedsYou.tsx", content: "<h2>{title}</h2>" },
  { file: "components/DecisionCard.tsx", content: "{option.description}" },
  { file: "components/DecisionCard.tsx", content: "{row.summary}" },
  { file: "components/DecisionResolver.tsx", content: "{decision.title}" },
  { file: "components/TaskDecisionRecord.tsx", content: "{decision.inputValues![input.id]}" },
  { file: "components/IssueThreadInteractionCard.tsx", content: "<SuggestTasksCard" },
  { file: "components/IssueThreadInteractionCard.tsx", content: "<ConnectionIntentInteractionBody" },
  { file: "components/IssueThreadInteractionCard.tsx", content: "<CompactDecisionAsk><PromptText>{compactTitle}" },
  { file: "components/IssueRecoveryActionCard.tsx", content: "{headline}" },
  { file: "components/IssueRecoveryActionCard.tsx", content: "{evidenceSummary.text}\n" },
  { file: "components/IssueRecoveryActionCard.tsx", content: ">{evidenceSummary.text}</span>" },
  { file: "components/IssueRunLedger.tsx", content: "{retryState.secondary}" },
  { file: "components/ToastViewport.tsx", content: "{toast.title}" },
  { file: "components/ToastViewport.tsx", content: "{toast.body}" },
  { file: "components/interrupt-handoff/InterruptHandoffViews.tsx", content: "{preview.text}" },
  { file: "components/interrupt-handoff/InterruptHandoffViews.tsx", content: "{bucket.detail}" },
  { file: "components/ApprovalPayload.tsx", content: "{String(value)}" },
  { file: "components/ApprovalPayload.tsx", content: "{String(payload.guidance)}" },
  { file: "components/ApprovalPayload.tsx", content: "{proposedComment}" },
  { file: "components/ApprovalPayload.tsx", content: "{String(plan)}" },
  { file: "components/actions/ActionCard.tsx", content: "{json}" },
  { file: "components/actions/ActionCard.tsx", content: "{reason}" },
  { file: "components/run-log/LogViewer.tsx", content: "{evt.message" },
  { file: "components/run-log/LogViewer.tsx", content: "{redactPathText(run.stderrExcerpt" },
  { file: "components/run-log/RunDetails.tsx", content: "redactPathText(payload.prompt" },
  { file: "components/run-log/RunDetails.tsx", content: "redactPathValue(payload.context" },
  { file: "components/run-log/RunDetails.tsx", content: "formatEnvForDisplay(payload.env" },
  { file: "components/DocumentDiffModal.tsx", content: "{row.text.length > 0" },
  { file: "pages/apps/app-detail/ActionTestDialog.tsx", content: "<RawResponseDisclosure value={value}" },
  { file: "pages/apps/app-detail/ActionTestDialog.tsx", content: "<RawResponseDisclosure value={outcome.result.result}" },
  { file: "components/search/SearchResultRow.tsx", content: "<HighlightedText\n        text={text}" },
];

function tagEnd(source: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote && source[i - 1] !== "\\") quote = null;
    } else if (c === "\"" || c === "'" || c === "`") {
      if (depth === 0 && c === "`") continue;
      quote = c;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
    } else if (c === ">" && depth === 0) {
      return i;
    }
  }
  return source.length;
}

function openElementsAt(source: string, index: number): string[] {
  const stack: Array<{ name: string; tag: string }> = [];
  const tagStart = /(?<![\w.)\]])<(\/?)([A-Za-z][\w.]*)?(?=[\s>/])/g;
  for (let match = tagStart.exec(source); match && match.index < index; match = tagStart.exec(source)) {
    const end = tagEnd(source, match.index + 1);
    const tag = source.slice(match.index, end + 1);
    const name = match[2] ?? "";
    if (match[1]) {
      const open = stack.map((entry) => entry.name).lastIndexOf(name);
      if (open >= 0) stack.length = open;
    } else if (!tag.endsWith("/>") && end >= index) {
      stack.push({ name, tag });
    } else if (!tag.endsWith("/>")) {
      stack.push({ name, tag });
    }
    tagStart.lastIndex = end + 1;
  }
  return stack.map((entry) => entry.tag);
}

const CONNECTION_SURFACE_DIRS = ["pages/apps", "features/connections", "components/ai-connections"];
const DECISION_VIEW_SURFACE_DIRS = ["components/decision-view"];
const RECORD_SURFACE_DIRS = ["components/records"];
const RECORD_SURFACE_FILES = ["pages/RecordDatabases.tsx", "pages/RecordDatabaseDetail.tsx"];
const PORTAL_TAG = /<(DialogContent|AlertDialogContent|SelectContent|SelectTrigger|PopoverContent|DropdownMenuContent|SheetContent|TooltipContent)\b/g;

function surfaceFilesInDir(dir: string): string[] {
  return readdirSync(join(UI_SRC, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(UI_SRC, path)).isDirectory()) return surfaceFilesInDir(path);
    return /\.tsx$/.test(name) && !/\.(test|stories)\.tsx$/.test(name) ? [path] : [];
  });
}

function collectPortals(files: readonly string[]) {
  return files.flatMap((file) => {
    const source = readFileSync(join(UI_SRC, file), "utf8");
    return [...source.matchAll(PORTAL_TAG)].map((match) => ({
      file,
      line: source.slice(0, match.index).split("\n").length,
      tag: source.slice(match.index, tagEnd(source, match.index! + 1) + 1),
    }));
  });
}

const CONNECTION_PORTALS = collectPortals(CONNECTION_SURFACE_DIRS.flatMap(surfaceFilesInDir));
const DECISION_VIEW_PORTALS = collectPortals(DECISION_VIEW_SURFACE_DIRS.flatMap(surfaceFilesInDir));
const RECORD_PORTALS = collectPortals([
  ...RECORD_SURFACE_DIRS.flatMap(surfaceFilesInDir),
  ...RECORD_SURFACE_FILES,
]);

describe("session replay text masking", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("records unmarked chrome text as it is while masking work-content task titles by default", () => {
    const html = `<nav><a>Tasks</a><a>Inbox</a></nav><h1>All tasks</h1><h2 class="${ANALYTICS_WORK_CONTENT_CLASS}">Re: Globex Q3 launch plan</h2><button>New task</button>`;
    expect(recordedTextOf(html, "Tasks")).toBe("Tasks");
    expect(recordedTextOf(html, "All tasks")).toBe("All tasks");
    expect(recordedTextOf(html, "Re: Globex Q3 launch plan")).toBe("*** ****** ** ****** ****");
    expect(recordedTextOf(html, "New task")).toBe("New task");
  });

  it("masks text inside each marker, at any depth", () => {
    expect(recordedTextOf(`<div class="${ANALYTICS_MASK_CLASS}"><p><span>Re: contract</span></p></div>`, "Re: contract")).toBe("*** ********");
    expect(recordedTextOf(`<div class="${ANALYTICS_NO_CAPTURE_CLASS}"><span>sk-123</span></div>`, "sk-123")).toBe("******");
    expect(recordedTextOf(`<div contenteditable="true"><p>Draft reply</p></div>`, "Draft reply")).toBe("***** *****");
    expect(recordedTextOf(`<div contenteditable="false"><p>Read only</p></div>`, "Read only")).toBe("Read only");
  });

  it("masks work content unless the page allows it", () => {
    const html = `<div class="${ANALYTICS_WORK_CONTENT_CLASS}"><p>Ship the Q3 plan</p></div>`;
    expect(recordedTextOf(html, "Ship the Q3 plan")).toBe("**** *** ** ****");
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      expect(recordedTextOf(html, "Ship the Q3 plan")).toBe("Ship the Q3 plan");
      document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "pending");
      expect(recordedTextOf(html, "Ship the Q3 plan")).toBe("**** *** ** ****");
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("keeps strict markers inside visible work content masked", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      const work = (inner: string) => `<div class="${ANALYTICS_WORK_CONTENT_CLASS}"><p>Plan <span>${inner}</span></p></div>`;
      expect(recordedTextOf(work(`</span><span class="${ANALYTICS_MASK_CLASS}">ana@acme.com`), "ana@acme.com")).toBe("************");
      expect(recordedTextOf(work(`</span><span contenteditable="true">Draft`), "Draft")).toBe("*****");
      expect(recordedTextOf(`<div class="${ANALYTICS_WORK_CONTENT_CLASS} ${ANALYTICS_MASK_CLASS}"><p>Both markers</p></div>`, "Both markers")).toBe("**** *******");
      // A work row inside a masked container shows (the task chat description).
      expect(recordedTextOf(`<div class="${ANALYTICS_MASK_CLASS}"><div class="${ANALYTICS_WORK_CONTENT_CLASS}"><p>Brief</p></div><p>Reply</p></div>`, "Brief")).toBe("Brief");
      expect(recordedTextOf(`<div class="${ANALYTICS_MASK_CLASS}"><div class="${ANALYTICS_WORK_CONTENT_CLASS}"><p>Brief</p></div><p>Reply</p></div>`, "Reply")).toBe("*****");
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("shows a task preview as work content only for the selected company's own task", () => {
    // A preview loads a task by id, so it can belong to another company than
    // the one whose source check set the page's visible flag.
    expect(workContentClassForCompany("co-1", "co-1")).toBe(ANALYTICS_WORK_CONTENT_CLASS);
    expect(workContentClassForCompany("co-2", "co-1")).toBe(ANALYTICS_MASK_CLASS);
    expect(workContentClassForCompany(undefined, "co-1")).toBe(ANALYTICS_MASK_CLASS);
    expect(workContentClassForCompany("co-1", null)).toBe(ANALYTICS_MASK_CLASS);
    expect(workContentClassForCompany(null, null)).toBe(ANALYTICS_MASK_CLASS);
    const quicklook = readFileSync(join(UI_SRC, "components/IssueLinkQuicklook.tsx"), "utf8");
    expect(quicklook).toContain("workContentClassForCompany(issue.companyId, selectedCompanyId)");
  });

  it.each([
    ["glpat", "-", "AbCdEfGhIjKlMnOpQr12"],
    ["ghp", "_", "AbCdEfGhIjKlMnOpQr12"],
    ["sk-proj", "-", "AbCdEfGhIjKlMnOpQr12"],
  ])("masks a %s credential in the rendered task preview", (prefix, separator, value) => {
    const token = [prefix, value].join(separator);
    const company = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
    } as ReturnType<typeof CompanyContext.useOptionalCompany>);
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      const html = renderTaskPreview(`Use **${token}** for the review.`);
      expect(recordedTextOf(html, value)).toBe(`Use ${stars(token)} for the review.`);
      expect(document.querySelector('[data-slot="task-preview-description"]')?.textContent)
        .toBe(`Use ${token} for the review.`);
    } finally {
      company.mockRestore();
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("always masks the text preview on an artifact card", () => {
    // `normalizePreviewText` on the server turns `glpat-AbC...` into
    // `glpat AbC...` and cuts the text, so no token format matches it.
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      for (const previewText of ["Use glpat AbCdEfGhIjKlMnOpQr12 for the review.", "Ship the Q3 launch plan by Friday"]) {
        const html = renderToStaticMarkup(
          <ArtifactPreview artifact={{ mediaKind: "document", contentPath: null, title: "Notes", source: "document", previewText }} />,
        );
        expect(recordedTextOf(html, previewText.slice(0, 8))).toBe(stars(previewText));
      }
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("masks a document card preview when its 4,000-character cut crosses a credential", () => {
    const card = (body: string) => renderToStaticMarkup(
      <DocumentCard title="Runbook" summary="Deploy steps" author="Ana" updatedAt="2026-11-30" filename="runbook.md" body={body} />,
    );
    const prose = "Deploy the staging cluster step by step. ";
    const lead = prose.repeat(97).slice(0, 3_990);
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      // The preview ends inside the token: `ghp_abcdef` would record in clear.
      expect(recordedTextOf(card(`${lead}ghp_abcdefghijklmnopqrstuvwxyz0123 and confirm.`), "Deploy the staging"))
        .not.toMatch(/[A-Za-z]/);
      // A long document with no credential at the cut still shows.
      expect(recordedTextOf(card(prose.repeat(200)), "Deploy the staging")).toContain("Deploy the staging cluster");
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("masks a cut task preview whose text holds a credential", () => {
    // The preview shows 177 characters. A credential that crosses that cut is
    // too short to match its format, so its first characters would record.
    const lead = "Please rotate the deploy credential for the staging cluster before the Friday release and tell the team in the channel when it is done so nobody is blocked on it. ";
    const company = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
    } as ReturnType<typeof CompanyContext.useOptionalCompany>);
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      for (const token of ["ghp_abcdefghijklmnopqrstuvwxyz0123", "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234", "Xk9pQ2mZ7rT4vB8nL3wY6sD1fH5jK0aCXk9pQ2mZ7rT4"]) {
        const html = renderTaskPreview(`${lead}${token} and confirm.`);
        const rendered = document.createElement("div");
        rendered.innerHTML = html;
        const shown = rendered.querySelector('[data-slot="task-preview-description"]')?.textContent ?? "";
        // The person sees the cut text, with the start of the credential.
        expect(shown.endsWith("...")).toBe(true);
        expect(shown).toContain(token.slice(0, 8));
        // The replay records none of it.
        expect(recordedTextOf(html, "Please rotate")).toBe(stars(shown));
      }
      // A cut preview with no credential still shows.
      const plain = renderTaskPreview(`${lead}${lead}`);
      expect(recordedTextOf(plain, "Please rotate")).toContain("Please rotate the deploy credential");
    } finally {
      company.mockRestore();
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it.each(["`", "*", "_", "["])("bounds %s runs before converting a task preview", (marker) => {
    const convert = MarkdownPlainText.markdownToPlainText;
    const conversion = vi.spyOn(MarkdownPlainText, "markdownToPlainText").mockImplementation((markdown) => {
      expect(markdown.length).toBeLessThanOrEqual(2_048);
      return convert(markdown);
    });
    const company = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
    } as ReturnType<typeof CompanyContext.useOptionalCompany>);
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      const html = renderTaskPreview(`Use ${marker.repeat(128_000)}x`);
      const recorded = recordedTextOf(html, "Use");
      const rendered = document.querySelector('[data-slot="task-preview-description"]')?.textContent ?? "";
      expect(conversion).toHaveBeenCalledTimes(1);
      expect(rendered.length).toBeLessThanOrEqual(180);
      expect(rendered).toContain("Use");
      expect(recorded).toBe(stars(rendered));
    } finally {
      company.mockRestore();
      conversion.mockRestore();
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
    }
  });

  it("sends the marker selector and the work content mask function to session replay", () => {
    expect(options.session_recording.maskTextSelector).toBe(ANALYTICS_MASK_TEXT_SELECTOR);
    expect(options.session_recording.maskTextFn).toBe(maskReplayText);
    expect(options.session_recording.maskAllInputs).toBe(true);
    expect(options.session_recording.blockClass).toBe(ANALYTICS_NO_CAPTURE_CLASS);
  });

  it("masks a voice transcript", () => {
    const html = renderToStaticMarkup(
      <VoiceTranscript agentName="Ada" entries={[{ id: "1", source: "user", text: "Read my latest Gmail", final: true, interrupted: false } as never]} />,
    );
    expect(recordedTextOf(html, "Read my latest Gmail")).toBe("**** ** ****** *****");
  });

  it("masks a tool result in a run transcript", () => {
    const html = renderToStaticMarkup(
      <RunTranscriptView
        mode="raw"
        entries={[{ kind: "tool_result", ts: "2026-01-01T00:00:00Z", toolUseId: "t1", toolName: "gmail_read", content: "Subject: Globex renewal", isError: false }]}
      />,
    );
    expect(recordedTextOf(html, "Globex renewal")).not.toMatch(/[A-Za-z]/);
  });

  it("masks the adapter command, prompt, context and environment of a run invocation", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(
      <RunInvocationCard
        censorUsernameInLogs={false}
        payload={{
          adapterType: "claude_local",
          command: "claude",
          commandArgs: ["--append", "Reply to jane@globex.com"],
          commandNotes: ["Loaded Globex renewal notes"],
          prompt: "Summarize the Globex renewal thread",
          context: { inbox: "jane@globex.com" },
          env: { GLOBEX_ACCOUNT: "globex-tenant" },
        }}
      />,
    ));
    const details = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Details"));
    await act(async () => details!.click());
    expect(replayLeaks("Reply to jane@globex.com", host)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Loaded Globex renewal notes", host)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Summarize the Globex renewal thread", host)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("jane@globex.com", host).recorded).toBe(false);
    expect(replayLeaks("globex-tenant", host)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Prompt", host)).toEqual({ rendered: true, recorded: true });
    await act(async () => root.unmount());
    host.remove();
  });

  it("masks document revision diff lines inside the diff dialog portal", async () => {
    const revision = (revisionNumber: number, body: string) => ({
      id: `rev-${revisionNumber}`, companyId: "c", documentId: "d", issueId: "i", key: "plan", revisionNumber,
      title: "Plan", format: "markdown", body, changeSummary: null, createdByAgentId: null, createdByUserId: null,
      createdAt: "2026-01-01T00:00:00Z",
    }) as unknown as DocumentRevision;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <DocumentDiffModal
          documentKey="plan"
          latestRevisionNumber={2}
          open
          onOpenChange={() => {}}
          revisionsQueryKey={["diff-test"]}
          revisionsQueryFn={async () => [revision(1, "Call Globex about renewal"), revision(2, "Email jane@globex.com the renewal")]}
        />
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Email jane@globex.com the renewal"));
    expect(host.contains(document.querySelector('[role="dialog"]'))).toBe(false);
    expect(replayLeaks("Call Globex about renewal", document.body)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Email jane@globex.com the renewal", document.body)).toEqual({ rendered: true, recorded: false });
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  });

  it("blocks secret markers entirely instead of masking them", () => {
    document.body.innerHTML = `<p class="${ANALYTICS_NO_CAPTURE_CLASS}"><span>pcgw_live_123</span></p><p>Copy token</p>`;
    expect(isBlockedFromReplay("pcgw_live_123")).toBe(true);
    expect(isBlockedFromReplay("Copy token")).toBe(false);
  });

  it.each([
    { name: "a linked Slack conversation", provider: "slack" as const, externalUrl: "https://globex.slack.com/archives/C1", label: "#globex-deals" },
    { name: "an unlinked Slack conversation", provider: "slack" as const, externalUrl: null, label: "#globex-deals" },
    { name: "a linked GitHub thread", provider: "github" as const, externalUrl: "https://github.com/globex/renewals/issues/7", label: "globex/renewals #7" },
    { name: "an email conversation", provider: "agentmail" as const, externalUrl: null, label: "jane@globex.com" },
  ])("masks the destination of $name in the conversation list", ({ provider, externalUrl, label }) => {
    document.body.innerHTML = renderToStaticMarkup(
      <ChatConversationList provider={provider} rows={[{ id: "c1", externalLabel: label, externalUrl, state: "completed", updatedAt: "2026-01-01T00:00:00Z" }]} />,
    );
    expect(replayLeaks(label)).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Completed")).toEqual({ rendered: true, recorded: true });
  });

  it.each(MASKED_SURFACES)("keeps the source mask on $content in $file", ({ file, content }) => {
    const source = readFileSync(join(UI_SRC, file), "utf8");
    const index = source.indexOf(content);
    expect(index, `content not found in ${file}`).toBeGreaterThanOrEqual(0);
    const contentTag = source.startsWith("<", index) ? source.slice(index, tagEnd(source, index + 1) + 1) : "";
    const elements = [...openElementsAt(source, index), contentTag];
    expect(elements.some((tag) => tag.includes("ANALYTICS_MASK_CLASS"))).toBe(true);
  });

  it.each([
    { file: "components/FileViewerSheet.tsx", content: "<WorkspaceFileMarkdownBody" },
    { file: "components/records/RecordDocumentSection.tsx", content: "<MarkdownBody" },
  ])("renders Markdown work content with the work marker at $content in $file", ({ file, content }) => {
    // An inner MarkdownBody without replayContent="work" carries the strict
    // mask, which wins over a work marker on its wrapper.
    const source = readFileSync(join(UI_SRC, file), "utf8");
    const index = source.indexOf(content);
    expect(index, `content not found in ${file}`).toBeGreaterThanOrEqual(0);
    expect(source.slice(index, tagEnd(source, index + 1) + 1)).toContain("replayContent=\"work\"");
  });

  it.each(WORK_CONTENT_SURFACES)("keeps the work content mask on $content in $file", ({ file, content }) => {
    const source = readFileSync(join(UI_SRC, file), "utf8");
    const index = source.indexOf(content);
    expect(index, `content not found in ${file}`).toBeGreaterThanOrEqual(0);
    const contentTag = source.startsWith("<", index) ? source.slice(index, tagEnd(source, index + 1) + 1) : "";
    const elements = [...openElementsAt(source, index), contentTag];
    // `workContentClassForCompany` picks the work marker for the selected company's own content.
    expect(elements.some((tag) => tag.includes("ANALYTICS_WORK_CONTENT_CLASS") || tag.includes("workContentClassForCompany("))).toBe(true);
  });

  it("finds the portaled content of connection and account surfaces", () => {
    expect(CONNECTION_PORTALS.length).toBeGreaterThan(40);
  });

  it.each(CONNECTION_PORTALS)("masks the portal at $file:$line", ({ tag }) => {
    expect(tag).toMatch(/ANALYTICS_MASK_CLASS|ANALYTICS_NO_CAPTURE_CLASS/);
  });

  it("finds the portaled content of decision-view and record surfaces", () => {
    expect(DECISION_VIEW_PORTALS.length).toBeGreaterThanOrEqual(2);
    expect(RECORD_PORTALS.length).toBeGreaterThanOrEqual(15);
  });

  it.each(DECISION_VIEW_PORTALS)("masks the decision-view portal at $file:$line", ({ tag }) => {
    expect(tag).toMatch(/ANALYTICS_MASK_CLASS|ANALYTICS_NO_CAPTURE_CLASS/);
  });

  it.each(RECORD_PORTALS)("masks the record portal at $file:$line", ({ tag }) => {
    expect(tag).toMatch(/ANALYTICS_WORK_CONTENT_CLASS|ANALYTICS_MASK_CLASS|ANALYTICS_NO_CAPTURE_CLASS/);
  });

  it("masks the subscription account label in AccountQuotaPanels", () => {
    document.body.innerHTML = renderToStaticMarkup(<AccountQuotaPanels accounts={[{
      provider: "anthropic", accountKey: "key", accountLabel: "fenwick.oriel@example.test", ok: true,
      windows: [{ label: "Weekly limit", usedPercent: 40, valueLabel: null, resetsAt: null, detail: null }],
    }]} />);
    expect(replayLeaks("fenwick.oriel@example.test")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Weekly limit")).toEqual({ rendered: true, recorded: true });
  });

  it("blocks the webhook URL and secret in WebhookFields CopyField", () => {
    document.body.innerHTML = renderToStaticMarkup(<>
      <CopyField label="Webhook URL" value="https://paperclip.example.test/api/routine-triggers/hook_k4Zr9Qe1" />
      <CopyField label="Authentication key" value="whsec_Tq8vLm2Rz7Np" />
    </>);
    expect(isBlockedFromReplay("hook_k4Zr9Qe1", document.body)).toBe(true);
    expect(isBlockedFromReplay("whsec_Tq8vLm2Rz7Np", document.body)).toBe(true);
  });

  it("filters incompatible OpenRouter models and masks account labels in AiConnectionPicker", () => {
    document.body.innerHTML = renderToStaticMarkup(<AiConnectionPicker
      adapterType="opencode_local" model="zai/glm-5" requirement={{ companyId: "company", provider: "openrouter" }}
      connections={[{ id: "router", grantId: "grant", companyId: "company", provider: "openrouter", method: "api_key",
        name: "Shared router", ownership: "shared", status: "connected" }]}
      currentUserId="user" agentId="agent" agentName="Nova" onChange={vi.fn()} onConnect={vi.fn()} />);
    expect(document.body.textContent).not.toContain("Shared router");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Responsible user’s connection"]')!.disabled).toBe(true);
    expect(document.body.textContent).toContain("Incompatible with this harness and model");

    document.body.innerHTML = renderToStaticMarkup(<AiConnectionPicker
      requirement={{ companyId: "company", provider: "anthropic" }}
      connections={[{ id: "connection", grantId: "grant", companyId: "company", provider: "anthropic", method: "api_key",
        name: "Shared Claude key", accountLabel: "orla.brisk@example.test", ownership: "shared", status: "connected" }]}
      currentUserId="user" agentId="agent" agentName="Nova" onChange={vi.fn()} onConnect={vi.fn()} />);
    expect(replayLeaks("orla.brisk@example.test")).toEqual({ rendered: true, recorded: false });

    document.body.innerHTML = renderToStaticMarkup(<AiConnectionPicker
      requirement={{ companyId: "company", provider: "anthropic" }}
      connections={[{ id: "mine", grantId: "grant", companyId: "company", provider: "anthropic", method: "subscription",
        name: "Orla's Claude Max", ownership: "personal", ownerUserId: "user", isDefault: true, status: "connected" }]}
      currentUserId="user" agentId="agent" agentName="Nova" onChange={vi.fn()} onConnect={vi.fn()} />);
    expect(replayLeaks("Orla's Claude Max")).toEqual({ rendered: true, recorded: false });
  });

  it("masks account labels in AiConnectionAccountControls, AiConnectionIdentity, and AiConnectionPoolRunDetails", () => {
    document.body.innerHTML = renderToStaticMarkup(<AiConnectionAccountControls
      account={{ id: "connection", grantId: "grant", companyId: "company", provider: "openai", method: "subscription",
        name: "Team ChatGPT", accountLabel: "tamsin.vale@example.test", ownership: "shared", status: "connected" }}
      grant={{ id: "grant", capabilities: { canRevoke: true, canEditAudience: false } } as ConnectionGrant}
      currentUserId="user" onMakeDefault={vi.fn()} onReconnect={vi.fn()} onRevoke={vi.fn()} />);
    expect(replayLeaks("tamsin.vale@example.test")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Reconnect")).toEqual({ rendered: true, recorded: true });

    document.body.innerHTML = renderToStaticMarkup(<AiConnectionIdentity connection={{
      id: "connection", grantId: "grant", companyId: "company", provider: "anthropic", method: "subscription",
      name: "Zephyr Labs Claude", accountLabel: "quill.marten@example.test", ownership: "shared", status: "connected",
    }} />);
    expect(replayLeaks("Zephyr Labs Claude")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("quill.marten@example.test")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("Company shared")).toEqual({ rendered: true, recorded: true });

    document.body.innerHTML = renderToStaticMarkup(<AiConnectionPoolRunDetails context={{
      aiRouterSelection: { binding: { provider: "anthropic" }, runtimeConfig: { model: "claude-sonnet" }, notes: [] },
      aiConnection: { accountName: "Juniper Ops Pool Account", connectionId: "connection" },
    }} />);
    expect(replayLeaks("Juniper Ops Pool Account")).toEqual({ rendered: true, recorded: false });
    expect(replayLeaks("claude-sonnet")).toEqual({ rendered: true, recorded: true });
  });

  it("blocks the setup prompt preview carrying pairing tokens in AgentSetupPrompt", async () => {
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const prompt = "Run: paperclipai pair --token pcp_pair_8f3kQz2LmWv";
      await act(async () => root.render(<AgentSetupPrompt prompt={prompt} />));
      await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
      expect(document.querySelector("pre[aria-label='Setup prompt']")).not.toBeNull();
      expect(isBlockedFromReplay("pcp_pair_8f3kQz2LmWv", document.body)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.matchMedia = prevMatchMedia;
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("never lets autocapture record element text or attribute values", () => {
    expect(options.mask_all_text).toBe(true);
    expect(options.mask_all_element_attributes).toBe(true);
  });

  it("always masks DecisionViewCard inline and in both pending and settled fullscreen dialog portals", async () => {
    const origNav = (window as { navigation?: unknown }).navigation;
    (window as { navigation?: unknown }).navigation = { addEventListener: () => {} };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const pendingInteraction: RequestDecisionViewInteraction = {
      id: "dv-pending",
      companyId: "co-1",
      issueId: "issue-1",
      kind: "request_decision_view",
      title: "Approve Globex renewal terms",
      status: "pending",
      continuationPolicy: "wake_assignee",
      resolverPolicy: "human_only",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      legacyResolverPolicyAliases: { requested: null, effective: null },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      payload: {
        version: 1,
        prompt: "Reply to jane@globex.com with pricing tier B",
        html: "<div>Interactive frame</div>",
        data: {},
        requireDraft: true,
      },
      result: null,
    };
    const settledInteraction: RequestDecisionViewInteraction = {
      ...pendingInteraction,
      id: "dv-settled",
      status: "answered",
      result: {
        version: 1,
        outcome: "submitted",
        value: { approved: true },
        summary: "Sent Globex renewal offer to jane@globex.com",
      },
    };

    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      // Pending inline card (e.g. standalone outside IssueChatThread)
      await act(async () => {
        root.render(<DecisionViewCard interaction={pendingInteraction} />);
      });
      expect(replayLeaks("Approve Globex renewal terms", host)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Reply to jane@globex.com with pricing tier B", host)).toEqual({ rendered: true, recorded: false });

      // Pending fullscreen Radix DialogContent portal (outside host on document.body)
      await act(async () => {
        root.render(<DecisionViewCard key="pending-fs" interaction={pendingInteraction} initialDisplayMode="fullscreen" />);
      });
      const pendingDialog = document.querySelector('[data-testid="decision-view-fullscreen"]');
      expect(pendingDialog).not.toBeNull();
      expect(host.contains(pendingDialog)).toBe(false);
      expect(replayLeaks("Approve Globex renewal terms", document.body)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Reply to jane@globex.com with pricing tier B", document.body)).toEqual({ rendered: true, recorded: false });

      // Settled read-only fullscreen Radix DialogContent portal
      await act(async () => {
        root.render(
          <DecisionViewCard
            key="settled-fs"
            interaction={settledInteraction}
            defaultExpandedResolved
            initialDisplayMode="fullscreen"
          />,
        );
      });
      const settledDialog = document.querySelector('[data-testid="decision-view-fullscreen"]');
      expect(settledDialog).not.toBeNull();
      expect(host.contains(settledDialog)).toBe(false);
      expect(replayLeaks("Approve Globex renewal terms", document.body)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Sent Globex renewal offer to jane@globex.com", document.body)).toEqual({ rendered: true, recorded: false });
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      await act(async () => root.unmount());
      host.remove();
      (window as { navigation?: unknown }).navigation = origNav;
    }
  });

  it("masks Paperclip Record surfaces, filter chips, and media preview portals as work content", async () => {
    const columns: RecordColumn[] = [
      {
        id: "col-status",
        companyId: "co-1",
        databaseId: "db-1",
        key: "stage",
        name: "Stage",
        description: null,
        kind: "status",
        position: 0,
        required: false,
        config: {
          options: [{ id: "opt-1", key: "negotiating", label: "Negotiating", group: "active" }],
        },
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: false,
        relationTargetDatabaseId: null,
        relationTargetDatabasePath: null,
        relationTargetDatabaseName: null,
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "col-email",
        companyId: "co-1",
        databaseId: "db-1",
        key: "contact_email",
        name: "Contact email",
        description: null,
        kind: "email",
        position: 1,
        required: false,
        config: {},
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: false,
        relationTargetDatabaseId: null,
        relationTargetDatabasePath: null,
        relationTargetDatabaseName: null,
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "col-rel",
        companyId: "co-1",
        databaseId: "db-1",
        key: "account",
        name: "Account",
        description: null,
        kind: "relation",
        position: 2,
        required: false,
        config: { cardinality: "many" },
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: true,
        relationTargetDatabaseId: "db-2",
        relationTargetDatabasePath: "crm/accounts",
        relationTargetDatabaseName: "Accounts",
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const sampleRecord: CompanyRecordDetail = {
      id: "rec-1",
      companyId: "co-1",
      databaseId: "db-1",
      databasePath: "crm/deals",
      databaseAccessMode: "company_open",
      recordKey: "deal-globex",
      naturalKeyHash: null,
      documentId: "doc-1",
      hasBody: true,
      body: "Confidential notes from Gmail thread with sk-proj-AbCdEfGhIjKlMnOpQr12",
      document: {
        documentId: "doc-1",
        format: "markdown",
        body: "Confidential notes from Gmail thread with sk-proj-AbCdEfGhIjKlMnOpQr12",
        latestRevisionId: "rev-1",
        latestRevisionNumber: 1,
        updatedAt: "2026-01-01T00:00:00Z",
        updatedByUserId: null,
        updatedByAgentId: null,
      },
      title: "Globex Enterprise Renewal",
      properties: {
        stage: "negotiating",
        contact_email: "jane@globex.com",
        account: [{ id: "11111111-1111-4111-8111-111111111111", title: "Globex Parent Corp", redacted: false }],
      },
      rawValues: {
        stage: "negotiating",
        contact_email: "jane@globex.com",
      },
      attachments: [],
      linkedIssues: [
        {
          linkId: "link-1",
          issueId: "iss-1",
          identifier: "ACME-42",
          title: "Re: Globex contract redlines",
          status: "in_progress",
          assigneeAgentId: null,
          assigneeUserId: null,
          relationship: "work",
          note: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      externalRef: { provider: "gmail", externalId: "msg_globex_99", url: null },
      generation: 1,
      position: 0,
      createdByUserId: null,
      createdByAgentId: null,
      updatedByUserId: null,
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const useCompanySpy = vi.spyOn(CompanyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useCompany>);
    const useOptionalCompanySpy = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useOptionalCompany>);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderRecordsSurface = () =>
      renderToStaticMarkup(
        <ThemeProvider>
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <RecordActiveFiltersRow
                columns={columns}
                filters={[
                  { field: "account", operator: "eq", value: "11111111-1111-4111-8111-111111111111" },
                  { field: "title", operator: "contains", value: "Globex Q4 filter" },
                ]}
                onFiltersChange={() => {}}
                relationLabels={new Map([["11111111-1111-4111-8111-111111111111", "Globex Parent Corp"]])}
              />
              <RecordTableView
                records={[sampleRecord as CompanyRecord]}
                columns={columns}
                onOpenRecord={() => {}}
                onUpdateProperty={() => {}}
              />
              <RecordBoardView
                records={[sampleRecord as CompanyRecord]}
                columns={columns}
                groupByColumn={columns[0]!}
                viewSettings={{ cardPreview: "document" }}
                onOpenRecord={() => {}}
                onMoveRecord={() => {}}
              />
              <RecordDetailContent
                mode="page"
                companyId="co-1"
                record={sampleRecord}
                columns={columns}
                onUpdateTitle={() => {}}
                onUpdateProperty={() => {}}
                onLinkRelation={() => {}}
                onLinkTask={() => {}}
                onUnlinkTask={() => {}}
                onSaveDocumentBody={() => {}}
                onToggleArchive={() => {}}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>,
      );

    try {
      document.body.innerHTML = renderRecordsSurface();
      for (const secret of [
        "Globex Enterprise Renewal",
        "jane@globex.com",
        "Globex Parent Corp",
        "Globex Q4 filter",
        "Re: Globex contract redlines",
        "Confidential notes from Gmail thread",
      ]) {
        expect(replayLeaks(secret)).toEqual({ rendered: true, recorded: false });
      }

      // When the company holds no connected-account data, work content shows
      // while credentials inside record notes still mask.
      document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
      document.body.innerHTML = renderRecordsSurface();
      expect(replayLeaks("Globex Enterprise Renewal")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Globex Parent Corp")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("sk-proj-AbCdEfGhIjKlMnOpQr12").recorded).toBe(false);
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      useCompanySpy.mockRestore();
      useOptionalCompanySpy.mockRestore();
      client.clear();
    }

    // Media preview dialog portals to document.body and masks filename as work content.
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <RecordMediaPreviewDialog
            open
            onOpenChange={() => {}}
            attachment={{
              id: "att-1",
              assetId: "asset-1",
              columnId: null,
              filename: "globex-signed-msa.pdf",
              contentType: "application/pdf",
              byteSize: 2048,
              mediaKind: "document",
              contentPath: "/api/assets/asset-1",
              createdAt: "2026-01-01T00:00:00Z",
            }}
          />,
        );
      });
      expect(host.contains(document.querySelector('[role="dialog"]'))).toBe(false);
      expect(replayLeaks("globex-signed-msa.pdf", document.body)).toEqual({ rendered: true, recorded: false });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("masks task titles across rows, boards, detail editors, previews, and navigation unless work content is visible", () => {
    const issue = {
      id: "iss-globex",
      companyId: "co-1",
      identifier: "ACME-77",
      title: "Fwd: Globex wire transfer instructions",
      description: null,
      status: "todo",
      priority: "medium",
      updatedAt: new Date("2026-06-01T00:00:00Z"),
      createdAt: new Date("2026-06-01T00:00:00Z"),
    } as unknown as Issue;

    const useCompanySpy = vi.spyOn(CompanyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useCompany>);
    const company = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
    } as ReturnType<typeof CompanyContext.useOptionalCompany>);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderTitles = (previewCompanyId = "co-1") =>
      renderToStaticMarkup(
        <ThemeProvider>
          <SidebarProvider>
            <QueryClientProvider client={client}>
              <MemoryRouter>
                <IssueRow issue={issue} presentation="legacy" />
                <IssueRow issue={{ ...issue, id: "iss-task", title: "Fwd: Globex canonical row" }} presentation="task" />
                <IssueRow issue={{ ...issue, id: "iss-refreshed", title: "Fwd: Globex refreshed row" }} presentation="task" appearance="refreshed" />
                <KanbanBoard issues={[{ ...issue, id: "iss-kanban", title: "Fwd: Globex kanban card" }]} onUpdateIssue={() => {}} />
                <InlineEditor value="Fwd: Globex detail heading" replayContent="work" onSave={() => {}} as="h2" />
                <IssueQuicklookCard
                  issue={{
                    id: "iss-preview",
                    companyId: previewCompanyId,
                    identifier: "ACME-88",
                    title: "Fwd: Globex quicklook title",
                    status: "todo",
                    priority: "medium",
                    updatedAt: new Date(0),
                  }}
                  linkTo="/ACME/issues/ACME-88"
                />
                <RecentTaskNavItem
                  task={{ id: "iss-recent", identifier: "ACME-99" }}
                  label="Fwd: Globex sidebar recent"
                />
                <IssueSiblingNavigation
                  navigation={{
                    previous: { ...issue, id: "iss-prev", title: "Fwd: Globex sibling task" },
                    next: null,
                    currentIndex: 1,
                    totalCount: 2,
                  }}
                />
              </MemoryRouter>
            </QueryClientProvider>
          </SidebarProvider>
        </ThemeProvider>,
      );

    try {
      document.body.innerHTML = renderTitles();
      for (const title of [
        "Fwd: Globex wire transfer instructions",
        "Fwd: Globex canonical row",
        "Fwd: Globex refreshed row",
        "Fwd: Globex kanban card",
        "Fwd: Globex detail heading",
        "Fwd: Globex quicklook title",
        "Fwd: Globex sidebar recent",
        "Fwd: Globex sibling task",
      ]) {
        expect(replayLeaks(title)).toEqual({ rendered: true, recorded: false });
      }

      document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
      document.body.innerHTML = renderTitles("co-1");
      expect(replayLeaks("Fwd: Globex wire transfer instructions")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex refreshed row")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex detail heading")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex quicklook title")).toEqual({ rendered: true, recorded: true });

      // Cross-company quicklook preview title stays masked even when the selected company allows work content.
      document.body.innerHTML = renderTitles("co-other");
      expect(replayLeaks("Fwd: Globex quicklook title")).toEqual({ rendered: true, recorded: false });
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      useCompanySpy.mockRestore();
      company.mockRestore();
      client.clear();
    }
  });
});
