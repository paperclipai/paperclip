import { uiStyle } from "@/lib/ui-refresh";
import { ProjectGitAuthorizationRequestCard } from "@/components/ProjectGitAuthorizationRequestCard";
import { itemVerdictHref } from "@/lib/item-verdict-links";
import { Link } from "@/lib/router";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Check,
  CheckCircle2,
  FileText,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleHelp,
  GitBranch,
  ListChecks,
  Loader2,
  MessageSquareQuote,
  Plug,
  Repeat,
  LayoutList,
  Layers,
  Search,
  Target,
  X,
  Zap,
} from "lucide-react";
import type { IssueDocument } from "@paperclipai/shared";
import { InteractionPreparationNotice } from "@/components/InteractionPreparationNotice";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";
import { ToolActionAuditHashCopy } from "@/components/ToolActionAuditHashCopy";
import { formatBoundedJsonText } from "@/lib/transcriptPresentation";
import { ConnectionIntentInteractionBody } from "@/features/connections/ConnectionIntentInteractionBody";
import { RoutineSuggestionCard } from "@/components/RoutineSuggestionCard";
import { ConnectedRoutineTemplateOfferCard } from "@/components/routines/ConnectedRoutineTemplateOfferCard";
import { BarProposalCard } from "@/components/responsibilities/BarProposalCard";
import { AutomationProposalCard } from "@/components/responsibilities/AutomationProposalCard";
import { DashboardChangesCard } from "@/components/responsibilities/DashboardChangesCard";
import { MarkdownBody } from "@/components/MarkdownBody";
import type { MentionOption } from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InteractionSuccessIcon } from "@/components/InteractionSuccessBurst";
import { armInteractionCelebration, clearInteractionCelebration, useCelebrationTrigger, useInteractionCelebration } from "@/lib/interaction-celebration";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { describeInteractionAudience } from "@/lib/interaction-audience";
import { interactionResolutionErrorMessage } from "@/lib/interaction-resolution-error";
import {
  clearDraft,
  loadStructuredDraft,
  saveStructuredDraft,
} from "@/lib/composer-draft";
import {
  isInteractionPreparingApproval,
  buildIssueThreadInteractionSummary,
  buildSuggestedTaskTree,
  collectSuggestedTaskClientKeys,
  normalizeRequestConfirmationTargetHref,
  type IssueThreadInteraction,
  type RequestCheckboxConfirmationInteraction,
  type RequestConfirmationInteraction,
  type RequestItemVerdictsInteraction,
  type RequestItemVerdictValue,
  type SuggestTasksInteraction,
  type SuggestedTaskTreeNode,
} from "@/lib/issue-thread-interactions";
import { TaskChatComposerTakeoverField, openTakeoverField } from "./TaskChatComposerTakeoverField";
import { claimReviseDraftWork, clearReviseDraft, getReviseDraft, releaseReviseDraftWork, reviseDraftKey, updateReviseDraft, useReviseDraft } from "@/lib/revise-draft-store";
import { cn } from "@/lib/utils";
import { markdownToPlainText } from "@/lib/markdown-plain-text";
import { questionResponseForInteraction, questionSetForInteraction } from "@/lib/question-card";
import { QuestionAnswerValue } from "./QuestionAnswerValue";
import { hasTextConstraints } from "@/lib/question-card";
import { interactionQuestionDraftKey, retireQuestionDraft } from "@/lib/question-draft";
import { InteractionQuestionForm } from "./InteractionQuestionForm";
import { questionCardTitle } from "@/lib/question-card";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { CoordinatorTaskCommitment } from "@/components/coordinator/CoordinatorTaskCommitment";
import { CoordinatorInteractionReceipt } from "@/components/coordinator/CoordinatorInteractionReceipt";
import { useCoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { decisionReceiptHref } from "@/lib/decision-receipt-navigation";
import {
  TaskChatComposerTakeoverControls,
  TaskChatComposerTakeoverHeader,
  useTaskChatComposerTakeoverActions,
} from "./TaskChatComposerTakeoverContext";
import { TaskChatPlanPreviewCard } from "./TaskChatPlanPreviewCard";
import { TaskChatRichInput } from "./TaskChatRichInput";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import {
  SuggestedTaskDetailDialog,
  findSuggestedTaskTreeNode,
} from "@/components/SuggestedTaskDetailDialog";
import {
  SuggestedTaskAssigneeInline,
  resolveSuggestedTaskAssignee,
} from "@/components/SuggestedTaskAssignee";

const TAKEOVER_TEXTAREA_CLASS =
  "min-h-16 resize-y border-0 bg-muted/35 text-sm shadow-none focus-visible:ring-0 focus-visible:ring-offset-0";

type SharedInteractionProps = Omit<
  ComponentProps<typeof IssueThreadInteractionCard>,
  "interaction" | "primaryActionOnRight"
>;

export interface TaskChatCompactInteractionCardProps extends SharedInteractionProps {
  interaction: IssueThreadInteraction;
  planDocument?: IssueDocument | null;
  showPlanPreview?: boolean;
  presentation?: "timeline" | "takeover";
  draftKey?: string;
  mentions?: MentionOption[];
}

const KIND_COPY = {
  suggest_tasks: {
    fallbackTitle: "Suggested tasks",
    label: "Tasks",
    icon: GitBranch,
  },
  ask_user_questions: {
    fallbackTitle: "Questions",
    label: "Questions",
    icon: CircleHelp,
  },
  request_confirmation: {
    fallbackTitle: "Confirmation",
    label: "Confirmation",
    icon: CheckCircle2,
  },
  request_checkbox_confirmation: {
    fallbackTitle: "Choose options",
    label: "Selection",
    icon: ListChecks,
  },
  request_item_verdicts: {
    fallbackTitle: "Review items",
    label: "Review",
    icon: MessageSquareQuote,
  },
  request_decision_view: {
    fallbackTitle: "Interactive review",
    label: "Interactive review",
    icon: Layers,
  },
  connection_intent: {
    fallbackTitle: "Connect service",
    label: "Connection",
    icon: Plug,
  },
  suggest_routine: {
    fallbackTitle: "Routine offer",
    label: "Routine",
    icon: Repeat,
  },
  recommend_routine_template: {
    fallbackTitle: "Routine recommendation",
    label: "Routine",
    icon: Repeat,
  },
  propose_responsibility_bar: {
    fallbackTitle: "Proposed bar",
    label: "Bar",
    icon: Target,
  },
  propose_automation: {
    fallbackTitle: "Proposed automation",
    label: "Automation",
    icon: Zap,
  },
  propose_dashboard_changes: {
    fallbackTitle: "Proposed dashboard changes",
    label: "Dashboard",
    icon: LayoutList,
  },
} as const;

function statusLabel(status: IssueThreadInteraction["status"]): string {
  return status.replaceAll("_", " ");
}

function statusTone(status: IssueThreadInteraction["status"]): string {
  if (status === "pending") return "text-(--status-agent-running)";
  if (status === "accepted" || status === "answered")
    return "text-(--status-task-icon-done)";
  if (status === "rejected" || status === "failed") return "text-destructive";
  return "text-muted-foreground";
}

function StatusIcon({ status }: { status: IssueThreadInteraction["status"] }) {
  if (status === "pending") {
    return (
      <Circle
        aria-hidden
        className={cn("h-3.5 w-3.5 fill-current", statusTone(status))}
      />
    );
  }
  if (status === "accepted" || status === "answered") {
    return (
      <Check aria-hidden className={cn("h-3.5 w-3.5", statusTone(status))} />
    );
  }
  if (status === "rejected" || status === "failed") {
    return <X aria-hidden className={cn("h-3.5 w-3.5", statusTone(status))} />;
  }
  return (
    <Circle aria-hidden className={cn("h-3.5 w-3.5", statusTone(status))} />
  );
}

function InteractionShell({
  interaction,
  audienceLabel,
  presentation,
  children,
}: {
  interaction: IssueThreadInteraction;
  audienceLabel?: string | null;
  presentation: "timeline" | "takeover";
  children: ReactNode;
}) {
  const mobile = useTaskChatComposerTakeoverActions()?.mobile;
  const kind = KIND_COPY[interaction.kind];
  const Icon = kind.icon;
  const title = (
    <div className="flex min-w-0 items-center gap-2">
      <Icon
        aria-hidden
        className={cn("h-4 w-4 shrink-0 text-muted-foreground", interaction.kind === "ask_user_questions" && "tc-question-icon")}
      />
      <strong className={cn("min-w-0 text-sm font-medium text-foreground", mobile ? "line-clamp-2 break-words" : "truncate")}>
        {interaction.kind === "ask_user_questions"
          ? questionCardTitle(interaction)
          : (interaction.title ?? kind.fallbackTitle)}
      </strong>
      {interaction.kind === "request_confirmation" &&
      interaction.payload.target?.type === "issue_document" &&
      interaction.payload.target.key === "plan" ? (
        <CompactTarget interaction={interaction} />
      ) : null}
      {interaction.status !== "pending" ? (
        <span
          className="inline-flex shrink-0 items-center gap-1 text-xs capitalize text-muted-foreground"
          data-testid="interaction-status-badge"
        >
          <StatusIcon status={interaction.status} />
          {statusLabel(interaction.status)}
        </span>
      ) : null}
    </div>
  );
  return (
    <article
      className={cn(
        "overflow-hidden",
        presentation === "timeline" &&
          "rounded-md border border-border bg-card/60",
      )}
    >
      {presentation === "takeover" ? (
        <TaskChatComposerTakeoverHeader>{title}</TaskChatComposerTakeoverHeader>
      ) : (
        <header className="flex min-w-0 items-start gap-2 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            {title}
            {audienceLabel ? (
              <p className="mt-0.5 pl-6 text-xs text-muted-foreground">
                {audienceLabel}
              </p>
            ) : null}
          </div>
        </header>
      )}
      <div
        className={
          presentation === "timeline"
            ? "border-t border-border/70 px-3 py-3"
            : undefined
        }
      >
        {children}
      </div>
    </article>
  );
}

function InteractionActionError({ message }: { message: string | null }) {
  return (
    <div aria-live="assertive" data-testid="interaction-action-error">
      {message ? (
        <div className="mt-2 rounded-sm border border-destructive/60 bg-destructive/10 px-2.5 py-2 text-sm text-destructive">
          {message}
        </div>
      ) : null}
    </div>
  );
}

function Details({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <details className="mt-2">
      <summary className="flex cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground">
        <ChevronDown aria-hidden className="h-3.5 w-3.5" /> Details
      </summary>
      <div className="mt-2 rounded-sm bg-muted/40 px-2.5 py-2 text-sm text-muted-foreground">
        {children}
      </div>
    </details>
  );
}

function ActionRow({
  children,
  hint,
}: {
  children: ReactNode;
  hint?: string | null;
}) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {hint ? (
        <span className="mr-auto text-xs text-muted-foreground">{hint}</span>
      ) : (
        <span className="mr-auto" />
      )}
      {children}
    </div>
  );
}

/** What a card shows of a note whose field was closed before it was sent. */
function UnsentNote({ text }: { text: string | undefined }) {
  const plain = text ? markdownToPlainText(text) : "";
  return plain ? <p className="mt-2 truncate text-xs text-muted-foreground">Unsent note: {plain}</p> : null;
}

function targetLabel(
  interaction:
    | RequestConfirmationInteraction
    | RequestCheckboxConfirmationInteraction
    | RequestItemVerdictsInteraction,
) {
  const target = interaction.payload.target;
  if (!target) return null;
  // A custom target key is a machine identifier for idempotency and stale
  // detection (e.g. `github:org/repo:pull:16`), not display copy. Only show a
  // custom target when the agent supplied a human label.
  if (target.type === "custom" && !target.label) return null;
  const label = target.label ?? (target.type === "issue_attachment" ? "Attachment" : target.key);
  const revision =
    target.type === "issue_attachment" || target.revisionNumber == null ? null : `v${target.revisionNumber}`;
  return [label, revision].filter(Boolean).join(" · ");
}

function CompactTarget({
  interaction,
}: {
  interaction:
    | RequestConfirmationInteraction
    | RequestCheckboxConfirmationInteraction
    | RequestItemVerdictsInteraction;
}) {
  const mobile = useTaskChatComposerTakeoverActions()?.mobile;
  const target = interaction.payload.target;
  const label = targetLabel(interaction);
  if (!target || !label) return null;
  if (mobile && target.type === "issue_document") {
    return (
      <a
        href={decisionReceiptHref({ issueHref: "", interactionId: interaction.id, target })}
        className="mt-1 flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 py-2 text-foreground hover:bg-muted"
      >
        <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 break-words text-sm font-medium">{target.label ?? target.key}</span>
        {target.revisionNumber != null && (
          <span className="font-mono text-xs text-muted-foreground">v{target.revisionNumber}</span>
        )}
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </a>
    );
  }
  const href = target.type === "issue_attachment"
    ? `/api/attachments/${encodeURIComponent(target.attachmentId)}/content`
    : target.href ? normalizeRequestConfirmationTargetHref(target.href)
      // A document on this chat opens in its document panel, like a reply's
      // `#document-<key>` link, so the person can read what they are asked to review.
      // Plan reviews keep their header chip; their plan preview opens the plan.
      : target.type === "issue_document" && target.key !== "plan" && (target.issueId ?? interaction.issueId) === interaction.issueId
        ? `#document-${encodeURIComponent(target.key)}`
        : null;
  if (href) {
    return (
      <a
        href={href}
        target={target.type === "issue_attachment" ? "_blank" : undefined}
        rel={target.type === "issue_attachment" ? "noreferrer" : undefined}
        className="inline-flex rounded-sm border border-border px-2 py-0.5 font-mono text-xs text-foreground hover:bg-muted/60"
      >
        {label}
      </a>
    );
  }
  return (
    <span className="inline-flex rounded-sm border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground">
      {label}
    </span>
  );
}

function PlanReviewPreview({
  interaction,
  planDocument,
}: {
  interaction: RequestConfirmationInteraction;
  planDocument?: IssueDocument | null;
}) {
  const coordinator = useCoordinatorPresentation();
  const target = interaction.payload.target;
  if (target?.type !== "issue_document" || target.key !== "plan") return null;

  const targetRevisionId = target.revisionId ?? null;
  const targetRevision = target.revisionNumber ?? null;
  const documentMatchesTarget = Boolean(
    planDocument &&
    (targetRevisionId != null
      ? planDocument.latestRevisionId === targetRevisionId
      : targetRevision == null ||
        planDocument.latestRevisionNumber === targetRevision),
  );

  return (
    <TaskChatPlanPreviewCard
      source={{
        kind: "saved",
        document: documentMatchesTarget ? planDocument : null,
        revision: targetRevision,
        fallbackTitle: target.label,
      }}
      href={coordinator ? decisionReceiptHref({ issueHref: `/issues/${interaction.issueId}`, interactionId: interaction.id, target }) : "#document-plan"}
      testId="plan-review-preview"
      ariaLabel={`Open ${target.label ?? (targetRevision == null ? "plan" : `plan revision ${targetRevision}`)}`}
    />
  );
}

/** Plan approvals read as decisions on a named plan revision, not a generic confirmation. */
function planReviewReceiptSummary(interaction: IssueThreadInteraction, reason: string | null): string | null {
  if (interaction.kind !== "request_confirmation") return null;
  const target = interaction.payload.target;
  if (target?.type !== "issue_document" || target.key !== "plan") return null;
  const plan = target.revisionNumber == null ? "the plan" : `Plan v${target.revisionNumber}`;
  if (interaction.status === "accepted") return `Approved ${plan}`;
  if (interaction.status === "rejected") return reason ? `Requested changes to ${plan}: ${reason}` : `Requested changes to ${plan}`;
  return null;
}

function receiptReason(interaction: IssueThreadInteraction): string | null {
  const result = interaction.result;
  if (!result) return null;
  if ("reason" in result && typeof result.reason === "string")
    return result.reason;
  if (interaction.kind === "ask_user_questions") {
    return (
      interaction.result?.cancellationReason ??
      interaction.result?.expirationReason?.replaceAll("_", " ") ??
      null
    );
  }
  return null;
}

function ReceiptDisclosure({
  interaction,
  externalReferences,
  compact = false,
}: {
  interaction: IssueThreadInteraction;
  externalReferences?: SharedInteractionProps["externalReferences"];
  compact?: boolean;
}) {
  const reason = receiptReason(interaction);
  const answerReason =
    reason ??
    (interaction.kind === "suggest_tasks"
      ? (interaction.result?.rejectionReason ?? null)
      : null);
  let request: ReactNode;

  if (interaction.kind === "ask_user_questions") {
    const questionSet = questionSetForInteraction(interaction);
    const response = questionResponseForInteraction(interaction, questionSet);
    request = (
      <div className="grid gap-3">
        {questionSet.description ? (
          <p className="text-sm text-muted-foreground">
            {questionSet.description}
          </p>
        ) : null}
        {questionSet.questions.map((question) => {
          const answer = response?.answers[question.id];
          const selected = (answer?.selectedOptionIds ?? []).map(
            (optionId) =>
              question.options?.find((option) => option.id === optionId)
                ?.label ?? optionId,
          );
          return (
            <div key={question.id}>
              {question.header ? (
                <p className="text-xs font-medium text-muted-foreground">
                  {question.header}
                </p>
              ) : null}
              <p className="text-sm text-foreground">{question.prompt}</p>
              {question.helpText ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {question.helpText}
                </p>
              ) : null}
              <div className="mt-1 text-sm text-foreground">
                <span className="font-medium">Answer: </span>
                <QuestionAnswerValue choices={selected} written={answer?.text ?? answer?.customText} plain={hasTextConstraints(question)} />
              </div>
            </div>
          );
        })}
      </div>
    );
  } else if (interaction.kind === "request_checkbox_confirmation") {
    const selected = new Set(interaction.result?.selectedOptionIds ?? []);
    const selectedLabels = interaction.payload.options
      .filter((option) => selected.has(option.id))
      .map((option) => option.label);
    request = (
      <div>
        <MarkdownBody className="text-sm text-foreground" externalReferences={externalReferences} mediaMode="reference">
          {interaction.payload.prompt}
        </MarkdownBody>
        {interaction.status === "accepted" ? (
          <p className="mt-1 text-sm font-medium text-foreground">
            Answer:{" "}
            {selectedLabels.length > 0
              ? selectedLabels.join(", ")
              : "No options selected"}
          </p>
        ) : null}
        {interaction.payload.detailsMarkdown ? (
          <div className="mt-2 text-sm">
            <MarkdownBody externalReferences={externalReferences}>
              {interaction.payload.detailsMarkdown}
            </MarkdownBody>
          </div>
        ) : null}
      </div>
    );
  } else if (interaction.kind === "request_decision_view") {
    request = (
      <div>
        <p className="text-sm text-foreground">{interaction.payload.prompt}</p>
        {interaction.result?.summary ? (
          <p className="mt-1 text-sm font-medium text-foreground">
            {interaction.result.summary}
          </p>
        ) : null}
      </div>
    );
  } else if (interaction.kind === "request_item_verdicts") {
    const verdicts = new Map(
      (interaction.result?.items ?? []).map((item) => [item.id, item]),
    );
    const decidedItems = interaction.payload.items.filter((item) =>
      verdicts.has(item.id),
    );
    request = (
      <div>
        <p className="text-sm text-foreground">{interaction.payload.prompt}</p>
        {decidedItems.length > 0 ? (
          <ul className="mt-2 grid gap-1 text-sm">
            {decidedItems.map((item) => {
              const verdict = verdicts.get(item.id);
              return (
                <li key={item.id}>
                  <span className="font-medium">{item.label}</span> ·{" "}
                  {verdict?.verdict}
                  {verdict?.reason ? ` — ${verdict.reason}` : ""}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="mt-1 text-sm font-medium text-foreground">
            No verdicts submitted
          </p>
        )}
        {interaction.payload.detailsMarkdown ? (
          <div className="mt-2 text-sm">
            <MarkdownBody externalReferences={externalReferences}>
              {interaction.payload.detailsMarkdown}
            </MarkdownBody>
          </div>
        ) : null}
      </div>
    );
  } else if (interaction.kind === "suggest_tasks") {
    const created = new Set(
      interaction.result?.createdTasks?.map((task) => task.clientKey) ?? [],
    );
    const createdTasks = interaction.payload.tasks.filter((task) =>
      created.has(task.clientKey),
    );
    request = (
      <div>
        {createdTasks.length > 0 ? (
          <ul className="grid gap-1 text-sm">
            {createdTasks.map((task) => (
              <li key={task.clientKey} className="font-medium">
                {task.title}
              </li>
            ))}
          </ul>
        ) : interaction.status === "accepted" ? (
          <p className="text-sm font-medium text-foreground">
            No tasks created
          </p>
        ) : null}
      </div>
    );
  } else if (interaction.kind === "connection_intent") {
    request = (
      <p className="text-sm text-foreground">
        {interaction.payload.requestingAgentName} requested access to{" "}
        {interaction.payload.serviceName}.
      </p>
    );
  } else if (interaction.kind === "suggest_routine") {
    request = (
      <p className="text-sm text-foreground">
        Repeat {interaction.payload.title}: {interaction.payload.cadenceLabel}.
      </p>
    );
  } else if (interaction.kind === "recommend_routine_template") {
    request = (
      <p className="text-sm text-foreground">
        {interaction.payload.recommendedTitle}: {interaction.payload.cadenceLabel}.
      </p>
    );
  } else if (interaction.kind === "propose_responsibility_bar") {
    request = (
      <p className="text-sm text-foreground">
        {interaction.payload.bar.standard} ({interaction.payload.templateLabel}: {interaction.payload.targetLabel}).
      </p>
    );
  } else if (interaction.kind === "propose_automation") {
    request = (
      <p className="text-sm text-foreground">
        {interaction.payload.title}: {interaction.payload.startLabel}.
      </p>
    );
  } else if (interaction.kind === "propose_dashboard_changes") {
    request = (
      <p className="text-sm text-foreground">
        {interaction.payload.message ?? (interaction.payload.changes.length === 1 ? "1 change to the dashboard." : `${interaction.payload.changes.length} changes to the dashboard.`)}
      </p>
    );
  } else {
    request = (
      <div className="grid gap-2">
        <MarkdownBody className="text-sm text-foreground" externalReferences={externalReferences} mediaMode="reference">
          {interaction.payload.prompt}
        </MarkdownBody>
        {interaction.payload.detailsMarkdown ? (
          <div className="text-sm">
            <MarkdownBody externalReferences={externalReferences}>
              {interaction.payload.detailsMarkdown}
            </MarkdownBody>
          </div>
        ) : null}
        {interaction.payload.toolAction ? (
          <div className="rounded-sm bg-muted/45 px-3 py-2.5 text-sm">
            <p>
              <strong>{interaction.payload.toolAction.toolDisplayName}</strong>{" "}
              · {interaction.payload.toolAction.risk} risk
            </p>
            {interaction.payload.toolAction.expiresAt ? <p className="mt-1">
              Expires{" "}
              {new Date(
                interaction.payload.toolAction.expiresAt,
              ).toLocaleString()}
            </p> : null}
            <div className="mt-2">
              <MarkdownBody externalReferences={externalReferences}>
                {interaction.payload.toolAction.previewMarkdown}
              </MarkdownBody>
            </div>
            <pre className={cn("mt-2 max-h-72 overflow-auto overscroll-y-contain whitespace-pre-wrap break-words font-mono text-xs", ANALYTICS_MASK_CLASS)}>
              {formatBoundedJsonText(interaction.payload.toolAction.argumentsSummaryJson)}
            </pre>
            <ToolActionAuditHashCopy hash={interaction.payload.toolAction.argumentsHash} />
          </div>
        ) : null}
        {interaction.payload.secretProposal ? (
          <dl className="grid gap-1 rounded-sm bg-muted/45 px-3 py-2.5 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Secret</dt>
              <dd>{interaction.payload.secretProposal.sourceSecretLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Binding</dt>
              <dd className="font-mono text-xs">
                {interaction.payload.secretProposal.configPath} →{" "}
                {interaction.payload.secretProposal.targetAgentName}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Why</dt>
              <dd>{interaction.payload.secretProposal.justification}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Expires</dt>
              <dd>
                {new Date(
                  interaction.payload.secretProposal.expiresAt,
                ).toLocaleString()}
              </dd>
            </div>
          </dl>
        ) : null}
      </div>
    );
  }

  const detail = (
    <div
      className={
        compact
          ? "space-y-3 pb-3 pl-7 pr-1"
          : "mt-2 space-y-3 border-t border-border/60 pt-3"
      }
    >
      {request}
      {answerReason ? (
        <p className="text-sm text-muted-foreground">
          <span className="font-medium">Reason:</span> {answerReason}
        </p>
      ) : null}
    </div>
  );

  const succeeded = interaction.status === "accepted" || interaction.status === "answered";
  const celebrating = useInteractionCelebration(interaction.id, succeeded);
  if (compact) {
    const summary =
      interaction.kind === "ask_user_questions" &&
      interaction.status === "answered"
        ? "Questions answered"
        : planReviewReceiptSummary(interaction, answerReason)
          ?? buildIssueThreadInteractionSummary(interaction);
    return (
      <details
        className="group"
        data-celebrating={celebrating ? "true" : undefined}
        data-testid={
          interaction.kind === "ask_user_questions" &&
          interaction.status === "answered"
            ? "task-chat-answered-questions-receipt"
            : "task-chat-interaction-receipt"
        }
      >
        <summary className={cn("relative flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-sm px-1 py-1.5 text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", celebrating && "interaction-celebrate-card")}>
          <span
            className="flex w-6 shrink-0 items-center justify-center"
            data-testid="task-chat-interaction-receipt-icon-slot"
          >
            <InteractionSuccessIcon
              celebrating={celebrating}
              icon={succeeded ? Check : KIND_COPY[interaction.kind].icon}
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          </span>
          <span>{summary}</span>
          <ChevronRight
            aria-hidden
            className="ml-auto h-3 w-3 shrink-0 text-muted-foreground opacity-0 transition-[opacity,transform] group-hover:opacity-70 group-focus-visible:opacity-70 group-open:rotate-90"
            data-testid="task-chat-interaction-receipt-caret"
          />
        </summary>
        {detail}
      </details>
    );
  }

  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
        View original request and resolution
      </summary>
      {detail}
    </details>
  );
}

function ConfirmationCard({
  interaction,
  planDocument,
  onAcceptInteraction,
  onRejectInteraction,
  externalReferences,
  errorMessage,
  draftKey,
  showPlanPreview,
  onUploadImage,
  mentions,
}: {
  interaction: RequestConfirmationInteraction;
  planDocument?: IssueDocument | null;
  onAcceptInteraction?: SharedInteractionProps["onAcceptInteraction"];
  onRejectInteraction?: SharedInteractionProps["onRejectInteraction"];
  externalReferences?: SharedInteractionProps["externalReferences"];
  errorMessage: (error: unknown) => string;
  draftKey?: string;
  showPlanPreview: boolean;
  onUploadImage?: SharedInteractionProps["onUploadImage"];
  mentions?: MentionOption[];
}) {
  const preparingApproval = isInteractionPreparingApproval(interaction);
  const target = interaction.payload.target;
  const sharedKey = reviseDraftKey(interaction.id, target?.type === "issue_document" ? target.revisionId : null);
  const [draft, updateDraft] = useReviseDraft(sharedKey);
  const { revising: rejecting, reason, working } = draft;
  const takeover = useTaskChatComposerTakeoverActions();
  const setRejecting = (revising: boolean) => {
    if (revising) openTakeoverField(() => updateDraft({ revising }));
    // Back to the message box keeps the note.
    else if (takeover) updateDraft({ revising });
    else clearReviseDraft(sharedKey);
  };
  const setReason = (value: string) => updateDraft({ reason: value });
  const [actionError, setActionError] = useState<string | null>(null);
  const [revisionUploading, setRevisionUploading] = useState(false);
  const { celebrating, triggerCelebration } = useCelebrationTrigger();
  const isPlanConfirmation =
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.key === "plan";
  const collectsRejectReason = Boolean(
    isPlanConfirmation ||
    interaction.payload.rejectRequiresReason ||
    interaction.payload.allowDeclineReason ||
    interaction.payload.declineReasonPlaceholder,
  );
  useEffect(() => {
    if (!draftKey) return;
    const legacyReason = loadStructuredDraft(draftKey, "");
    const current = getReviseDraft(sharedKey);
    if (legacyReason && !current.reason && !current.revising && !current.working) {
      updateReviseDraft(sharedKey, { reason: legacyReason, revising: true });
    }
    clearDraft(draftKey);
  }, [draftKey, sharedKey]);
  useEffect(() => {
    if (interaction.status !== "pending") clearReviseDraft(sharedKey);
  }, [interaction.status, sharedKey]);
  async function resolve(action: "accept" | "reject") {
    if (
      action === "reject" &&
      interaction.payload.rejectRequiresReason &&
      !reason.trim()
    )
      return;
    if (!claimReviseDraftWork(sharedKey, action)) return;
    setActionError(null);
    if (action === "accept") armInteractionCelebration(interaction.id);
    try {
      if (action === "accept") {
        await onAcceptInteraction?.(interaction);
        triggerCelebration(interaction.id);
      } else {
        await onRejectInteraction?.(interaction, reason.trim() || undefined);
      }
      if (draftKey) clearDraft(draftKey);
      clearReviseDraft(sharedKey);
    } catch (error) {
      clearInteractionCelebration(interaction.id);
      setActionError(errorMessage(error));
    } finally {
      releaseReviseDraftWork(sharedKey);
    }
  }

  const reasonField = rejecting && takeover ? (
    <TaskChatComposerTakeoverField
      fieldKey="reason"
      label={`${interaction.payload.rejectReasonLabel ?? "What should change?"}${interaction.payload.rejectRequiresReason ? "" : " (optional)"}`}
      error={actionError}
      submitLabel={interaction.payload.rejectLabel ?? "Reject"}
      submitDisabled={revisionUploading || (Boolean(interaction.payload.rejectRequiresReason) && !reason.trim()) || !onRejectInteraction}
      submitting={working === "reject"}
      backDisabled={working !== null || revisionUploading}
      onSubmit={() => void resolve("reject")}
      onBack={() => setRejecting(false)}
      input={{
        id: `${interaction.id}-reject-reason`,
        testId: isPlanConfirmation ? "plan-revision-composer" : undefined,
        plainText: !isPlanConfirmation,
        value: reason,
        onChange: setReason,
        placeholder: interaction.payload.declineReasonPlaceholder ?? (isPlanConfirmation ? "Describe what should change" : "Add a short note"),
        disabled: working !== null,
        imageUploadHandler: onUploadImage,
        mentions,
        onUploadingChange: setRevisionUploading,
      }}
    />
  ) : null;

  return (
    <div
      className="relative"
      data-celebrating={celebrating ? "true" : undefined}
    >
      {isPlanConfirmation && showPlanPreview ? (
        <PlanReviewPreview
          interaction={interaction}
          planDocument={planDocument}
        />
      ) : isPlanConfirmation && rejecting && !takeover ? null : (
        <div className="space-y-2">
          <MarkdownBody className="text-sm leading-5 text-foreground" externalReferences={externalReferences} mediaMode="reference">
            {isPlanConfirmation
              ? "Do you accept this plan?"
              : interaction.payload.prompt}
          </MarkdownBody>
          {!isPlanConfirmation ? (
            <CompactTarget interaction={interaction} />
          ) : null}
        </div>
      )}
      {!isPlanConfirmation && interaction.payload.detailsMarkdown ? (
        <Details>
          <MarkdownBody externalReferences={externalReferences}>
            {interaction.payload.detailsMarkdown}
          </MarkdownBody>
        </Details>
      ) : null}
      {interaction.payload.toolAction ? (
        <div className="mt-3 space-y-2 rounded-sm bg-muted/45 px-3 py-2.5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{interaction.payload.toolAction.toolDisplayName}</strong>
            <span
              className={cn(
                "text-xs font-medium capitalize",
                interaction.payload.toolAction.risk === "destructive"
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {interaction.payload.toolAction.risk} risk
            </span>
            {interaction.payload.toolAction.expiresAt ? <span className="ml-auto text-xs text-muted-foreground">
              Expires{" "}
              {new Date(
                interaction.payload.toolAction.expiresAt,
              ).toLocaleString()}
            </span> : null}
          </div>
          <MarkdownBody externalReferences={externalReferences}>
            {interaction.payload.toolAction.previewMarkdown}
          </MarkdownBody>
          <details>
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
              Arguments
            </summary>
            <pre className={cn("mt-2 max-h-72 overflow-auto overscroll-y-contain whitespace-pre-wrap break-words font-mono text-xs text-foreground", ANALYTICS_MASK_CLASS)}>
              {formatBoundedJsonText(interaction.payload.toolAction.argumentsSummaryJson)}
            </pre>
            <ToolActionAuditHashCopy hash={interaction.payload.toolAction.argumentsHash} />
          </details>
        </div>
      ) : null}
      {interaction.payload.secretProposal ? (
        <dl className="mt-3 grid gap-2 rounded-sm bg-muted/45 px-3 py-2.5 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">Secret</dt>
            <dd>{interaction.payload.secretProposal.sourceSecretLabel}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Binding</dt>
            <dd className="font-mono text-xs">
              {interaction.payload.secretProposal.configPath} →{" "}
              {interaction.payload.secretProposal.targetAgentName}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Why</dt>
            <dd>{interaction.payload.secretProposal.justification}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Expires</dt>
            <dd>
              {new Date(
                interaction.payload.secretProposal.expiresAt,
              ).toLocaleString()}
            </dd>
          </div>
        </dl>
      ) : null}
      {rejecting && !takeover ? (
        <div className={cn("space-y-2", !isPlanConfirmation && "mt-3")}>
          <p
            id={`${interaction.id}-reject-reason-label`}
            className="text-xs font-medium leading-4 text-foreground"
          >
            {interaction.payload.rejectReasonLabel ?? "What should change?"}
            {interaction.payload.rejectRequiresReason ? "" : " (optional)"}
          </p>
          {isPlanConfirmation ? (
            <TaskChatRichInput
              value={reason}
              onChange={setReason}
              placeholder={
                interaction.payload.declineReasonPlaceholder ??
                "Describe what should change"
              }
              imageUploadHandler={onUploadImage}
              mentions={mentions}
              disabled={working !== null}
              autoFocus
              onUploadingChange={setRevisionUploading}
              onSubmit={() => {
                if (!revisionUploading) void resolve("reject");
              }}
              ariaLabelledBy={`${interaction.id}-reject-reason-label`}
              testId="plan-revision-composer"
              showImageAttachControls={false}
            />
          ) : (
            <Textarea
              id={`${interaction.id}-reject-reason`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={
                interaction.payload.declineReasonPlaceholder ??
                "Add a short note"
              }
              className={TAKEOVER_TEXTAREA_CLASS}
              autoFocus
            />
          )}
        </div>
      ) : null}
      {takeover && !rejecting ? <UnsentNote text={reason} /> : null}
      {reasonField ? null : <InteractionActionError message={actionError} />}
      {preparingApproval ? <InteractionPreparationNotice /> : null}
      {reasonField ?? <ActionRow>
        {rejecting ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null}
              onClick={() => {
                setRejecting(false);
              }}
            >
              Back
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                working !== null ||
                revisionUploading ||
                (Boolean(interaction.payload.rejectRequiresReason) &&
                  !reason.trim()) ||
                !onRejectInteraction
              }
              onClick={() => void resolve("reject")}
            >
              {working === "reject" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : null}
              {interaction.payload.rejectLabel ?? "Reject"}
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null || !onRejectInteraction}
              onClick={() =>
                collectsRejectReason
                  ? setRejecting(true)
                  : void resolve("reject")
              }
            >
              {interaction.payload.rejectLabel ?? "Reject"}
            </Button>
            <Button
              type="button"
              size="sm"
              data-celebrating={celebrating ? "true" : undefined}
              className={cn(celebrating && "interaction-celebrate-button")}
              disabled={working !== null || preparingApproval || !onAcceptInteraction}
              onClick={() => void resolve("accept")}
            >
              {working === "accept" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : celebrating ? (
                <InteractionSuccessIcon
                  celebrating
                  variant="inline"
                  celebratingClassName="h-4 w-4 shrink-0 text-current"
                />
              ) : null}
              {interaction.payload.acceptLabel ?? "Approve"}
            </Button>
          </>
        )}
      </ActionRow>}
    </div>
  );
}

function CheckboxConfirmationCard({
  interaction,
  onAcceptInteraction,
  onRejectInteraction,
  externalReferences,
  errorMessage,
  draftKey,
}: {
  interaction: RequestCheckboxConfirmationInteraction;
  onAcceptInteraction?: SharedInteractionProps["onAcceptInteraction"];
  onRejectInteraction?: SharedInteractionProps["onRejectInteraction"];
  externalReferences?: SharedInteractionProps["externalReferences"];
  errorMessage: (error: unknown) => string;
  draftKey?: string;
}) {
  const restored = draftKey
    ? loadStructuredDraft<{ selected: string[]; reason: string }>(draftKey, {
        selected: interaction.payload.defaultSelectedOptionIds ?? [],
        reason: "",
      })
    : null;
  const [selected, setSelected] = useState(
    () =>
      new Set(
        restored?.selected ??
          interaction.payload.defaultSelectedOptionIds ??
          [],
      ),
  );
  const preparingApproval = isInteractionPreparingApproval(interaction);
  const takeover = useTaskChatComposerTakeoverActions();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState(restored?.reason ?? "");
  const [filter, setFilter] = useState("");
  const [working, setWorking] = useState<"accept" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { celebrating, triggerCelebration } = useCelebrationTrigger();
  const collectsRejectReason = Boolean(
    interaction.payload.rejectRequiresReason ||
    interaction.payload.allowDeclineReason ||
    interaction.payload.declineReasonPlaceholder,
  );
  const minimum = interaction.payload.minSelected ?? 0;
  const maximum = interaction.payload.maxSelected ?? Number.POSITIVE_INFINITY;
  const validCount = selected.size >= minimum && selected.size <= maximum;
  const visibleOptions = interaction.payload.options.filter((option) => {
    const query = filter.trim().toLowerCase();
    return (
      !query ||
      option.label.toLowerCase().includes(query) ||
      option.description?.toLowerCase().includes(query)
    );
  });
  useEffect(() => {
    if (draftKey)
      saveStructuredDraft(draftKey, { selected: [...selected], reason });
  }, [draftKey, reason, selected]);

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else if (next.size < maximum) next.add(id);
      return next;
    });
  }

  async function resolve(action: "accept" | "reject") {
    if (action === "accept" && !validCount) return;
    if (
      action === "reject" &&
      interaction.payload.rejectRequiresReason &&
      !reason.trim()
    )
      return;
    setWorking(action);
    setActionError(null);
    if (action === "accept") armInteractionCelebration(interaction.id);
    try {
      if (action === "accept") {
        await onAcceptInteraction?.(interaction, undefined, [...selected]);
        triggerCelebration(interaction.id);
      } else {
        await onRejectInteraction?.(interaction, reason.trim() || undefined);
      }
      if (draftKey) clearDraft(draftKey);
    } catch (error) {
      clearInteractionCelebration(interaction.id);
      setActionError(errorMessage(error));
    } finally {
      setWorking(null);
    }
  }

  const countHint =
    maximum < Number.POSITIVE_INFINITY
      ? `${selected.size} selected · choose ${minimum}–${maximum}`
      : minimum > 0
        ? `${selected.size} selected · at least ${minimum}`
        : `${selected.size} selected`;

  const reasonField = rejecting && takeover ? (
    <TaskChatComposerTakeoverField
      fieldKey="reason"
      label={`${interaction.payload.rejectReasonLabel ?? "What should change?"}${interaction.payload.rejectRequiresReason ? "" : " (optional)"}`}
      error={actionError}
      submitLabel={interaction.payload.rejectLabel ?? "Decline"}
      submitDisabled={(Boolean(interaction.payload.rejectRequiresReason) && !reason.trim()) || !onRejectInteraction}
      submitting={working === "reject"}
      backDisabled={working !== null}
      onSubmit={() => void resolve("reject")}
      onBack={() => setRejecting(false)}
      input={{
        id: `${interaction.id}-reject-reason`,
        plainText: true,
        value: reason,
        onChange: setReason,
        placeholder: interaction.payload.declineReasonPlaceholder ?? "Add a short note",
        disabled: working !== null,
      }}
    />
  ) : null;

  return (
    <div
      className="relative"
      data-celebrating={celebrating ? "true" : undefined}
    >
      <div className="space-y-2">
        <div id={`${interaction.id}-prompt`}>
          <MarkdownBody className="text-sm leading-5 text-foreground" externalReferences={externalReferences} mediaMode="reference">
            {interaction.payload.prompt}
          </MarkdownBody>
        </div>
        <CompactTarget interaction={interaction} />
      </div>
      <div
        className="mt-3 grid gap-1"
        role="group"
        aria-labelledby={`${interaction.id}-prompt`}
      >
        {interaction.payload.options.length > 10 ? (
          <label className="relative mb-1 block">
            <Search
              className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter options"
              aria-label="Filter options"
              className="pl-8"
            />
          </label>
        ) : null}
        {visibleOptions.map((option) => (
          <label
            key={option.id}
            data-selected={selected.has(option.id) ? "true" : "false"}
            className="tc-question-option flex cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 hover:bg-muted/50"
          >
            <Checkbox
              checked={selected.has(option.id)}
              onCheckedChange={() => toggle(option.id)}
              data-selected={selected.has(option.id) ? "true" : "false"}
              className="tc-option-indicator mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-sm leading-5 text-foreground">
                {option.label}
              </span>
              {option.description ? (
                <span className="block text-xs leading-4 text-muted-foreground">
                  {option.description}
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
      {interaction.payload.detailsMarkdown ? (
        <Details>
          <MarkdownBody externalReferences={externalReferences}>
            {interaction.payload.detailsMarkdown}
          </MarkdownBody>
        </Details>
      ) : null}
      {rejecting && !takeover ? (
        <div className="mt-3 space-y-1.5">
          <label
            htmlFor={`${interaction.id}-reject-reason`}
            className="text-xs font-medium text-foreground"
          >
            {interaction.payload.rejectReasonLabel ?? "What should change?"}
            {interaction.payload.rejectRequiresReason ? "" : " (optional)"}
          </label>
          <Textarea
            id={`${interaction.id}-reject-reason`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={
              interaction.payload.declineReasonPlaceholder ?? "Add a short note"
            }
            className={TAKEOVER_TEXTAREA_CLASS}
            autoFocus
          />
        </div>
      ) : null}
      {takeover && !rejecting ? <UnsentNote text={reason} /> : null}
      {reasonField ? null : <InteractionActionError message={actionError} />}
      {preparingApproval ? <InteractionPreparationNotice /> : null}
      {reasonField ?? <ActionRow hint={countHint}>
        {rejecting ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null}
              onClick={() => setRejecting(false)}
            >
              Back
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                working !== null ||
                (Boolean(interaction.payload.rejectRequiresReason) &&
                  !reason.trim()) ||
                !onRejectInteraction
              }
              onClick={() => void resolve("reject")}
            >
              {working === "reject" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : null}
              {interaction.payload.rejectLabel ?? "Decline"}
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null || !onRejectInteraction}
              onClick={() =>
                collectsRejectReason
                  ? openTakeoverField(() => setRejecting(true))
                  : void resolve("reject")
              }
            >
              {interaction.payload.rejectLabel ?? "Decline"}
            </Button>
            <Button
              type="button"
              size="sm"
              data-celebrating={celebrating ? "true" : undefined}
              className={cn(celebrating && "interaction-celebrate-button")}
              disabled={working !== null || preparingApproval || !validCount || !onAcceptInteraction}
              onClick={() => void resolve("accept")}
            >
              {working === "accept" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : celebrating ? (
                <InteractionSuccessIcon
                  celebrating
                  variant="inline"
                  celebratingClassName="h-4 w-4 shrink-0 text-current"
                />
              ) : null}
              {interaction.payload.acceptLabel ?? "Confirm selection"}
            </Button>
          </>
        )}
      </ActionRow>}
    </div>
  );
}

function SuggestedTaskRow({
  node,
  selected,
  onToggle,
  onInspect,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
}: {
  node: SuggestedTaskTreeNode;
  selected: Set<string>;
  onToggle: (node: SuggestedTaskTreeNode) => void;
  onInspect: (node: SuggestedTaskTreeNode) => void;
  agentMap?: SharedInteractionProps["agentMap"];
  currentUserId?: SharedInteractionProps["currentUserId"];
  userLabelMap?: SharedInteractionProps["userLabelMap"];
  userProfileMap?: SharedInteractionProps["userProfileMap"];
}) {
  if (node.task.hiddenInPreview) return null;
  const hiddenCount = collectSuggestedTaskClientKeys(node).filter(
    (key) =>
      key !== node.task.clientKey &&
      node.children.some(
        (child) => child.task.clientKey === key && child.task.hiddenInPreview,
      ),
  ).length;
  const assignee = resolveSuggestedTaskAssignee({
    agentId: node.task.assigneeAgentId,
    userId: node.task.assigneeUserId,
    agentMap,
    currentUserId,
    userLabelMap,
    userProfileMap,
  });
  return (
    <li>
      <div className="flex items-start gap-2 rounded-sm px-2 py-1.5 hover:bg-muted/50">
        <Checkbox
          checked={selected.has(node.task.clientKey)}
          onCheckedChange={() => onToggle(node)}
          aria-label={`Include ${node.task.title}`}
          className="mt-0.5"
        />
        <button
          type="button"
          onClick={() => onInspect(node)}
          className="min-w-0 flex-1 cursor-pointer rounded-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="block text-sm leading-5 text-foreground">
            {node.task.title}
          </span>
          {assignee || hiddenCount > 0 ? (
            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {assignee ? (
                <SuggestedTaskAssigneeInline
                  assignee={assignee}
                  size={16}
                  testId="suggested-task-row-assignee"
                />
              ) : null}
              {hiddenCount > 0 ? (
                <span>+ {hiddenCount} hidden follow-up</span>
              ) : null}
            </span>
          ) : null}
        </button>
      </div>
      {node.children.length > 0 ? (
        <ul className="ml-4 border-l border-border/80 pl-2">
          {node.children.map((child) => (
            <SuggestedTaskRow
              key={child.task.clientKey}
              node={child}
              selected={selected}
              onToggle={onToggle}
              onInspect={onInspect}
              agentMap={agentMap}
              currentUserId={currentUserId}
              userLabelMap={userLabelMap}
              userProfileMap={userProfileMap}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function SuggestedTasksCard({
  interaction,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
  externalReferences,
  onAcceptInteraction,
  onRejectInteraction,
  errorMessage,
  draftKey,
  coordinator = false,
}: {
  interaction: SuggestTasksInteraction;
  agentMap?: SharedInteractionProps["agentMap"];
  currentUserId?: SharedInteractionProps["currentUserId"];
  userLabelMap?: SharedInteractionProps["userLabelMap"];
  userProfileMap?: SharedInteractionProps["userProfileMap"];
  externalReferences?: SharedInteractionProps["externalReferences"];
  onAcceptInteraction?: SharedInteractionProps["onAcceptInteraction"];
  onRejectInteraction?: SharedInteractionProps["onRejectInteraction"];
  errorMessage: (error: unknown) => string;
  draftKey?: string;
  coordinator?: boolean;
}) {
  const roots = useMemo(
    () => buildSuggestedTaskTree(interaction.payload.tasks),
    [interaction.payload.tasks],
  );
  const taskByKey = useMemo(
    () =>
      new Map(interaction.payload.tasks.map((task) => [task.clientKey, task])),
    [interaction.payload.tasks],
  );
  const [inspectedClientKey, setInspectedClientKey] = useState<string | null>(
    null,
  );
  const inspectedNode = useMemo(
    () => findSuggestedTaskTreeNode(roots, inspectedClientKey),
    [roots, inspectedClientKey],
  );
  const inspectedParentTitle = inspectedNode?.task.parentClientKey
    ? (taskByKey.get(inspectedNode.task.parentClientKey)?.title ?? null)
    : null;
  const restored = draftKey
    ? loadStructuredDraft<{ selected: string[]; reason: string }>(draftKey, {
        selected: interaction.payload.tasks.map((task) => task.clientKey),
        reason: "",
      })
    : null;
  const [selected, setSelected] = useState(
    () =>
      new Set(
        restored?.selected ??
          interaction.payload.tasks.map((task) => task.clientKey),
      ),
  );
  const takeover = useTaskChatComposerTakeoverActions();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState(restored?.reason ?? "");
  const [filter, setFilter] = useState("");
  const [working, setWorking] = useState<"accept" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (draftKey)
      saveStructuredDraft(draftKey, { selected: [...selected], reason });
  }, [draftKey, reason, selected]);
  const visibleRoots = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return roots;
    function retain(node: SuggestedTaskTreeNode): SuggestedTaskTreeNode | null {
      const children = node.children
        .map(retain)
        .filter((child): child is SuggestedTaskTreeNode => child !== null);
      const assignee = resolveSuggestedTaskAssignee({
        agentId: node.task.assigneeAgentId,
        userId: node.task.assigneeUserId,
        agentMap,
        currentUserId,
        userLabelMap,
        userProfileMap,
      });
      const matches =
        node.task.title.toLowerCase().includes(query) ||
        node.task.description?.toLowerCase().includes(query) ||
        assignee?.name.toLowerCase().includes(query);
      return matches || children.length > 0 ? { ...node, children } : null;
    }
    return roots
      .map(retain)
      .filter((node): node is SuggestedTaskTreeNode => node !== null);
  }, [agentMap, currentUserId, filter, roots, userLabelMap, userProfileMap]);

  function toggle(node: SuggestedTaskTreeNode) {
    setSelected((current) => {
      const next = new Set(current);
      const subtree = collectSuggestedTaskClientKeys(node);
      if (next.has(node.task.clientKey))
        subtree.forEach((key) => next.delete(key));
      else {
        subtree.forEach((key) => next.add(key));
        let parentKey = node.task.parentClientKey;
        while (parentKey) {
          next.add(parentKey);
          parentKey = taskByKey.get(parentKey)?.parentClientKey;
        }
      }
      return next;
    });
  }

  async function resolve(action: "accept" | "reject", rejectionReason = reason) {
    setWorking(action);
    setActionError(null);
    try {
      if (action === "accept")
        await onAcceptInteraction?.(interaction, [...selected]);
      else await onRejectInteraction?.(interaction, rejectionReason.trim() || undefined);
      if (draftKey) clearDraft(draftKey);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setWorking(null);
    }
  }

  const reasonField = rejecting && takeover ? (
    <TaskChatComposerTakeoverField
      fieldKey="reason"
      label={coordinator ? "What should change?" : "Why should these tasks change? (optional)"}
      error={actionError}
      submitLabel={coordinator ? "Request revision" : "Send back"}
      submitDisabled={!onRejectInteraction || (coordinator && !reason.trim())}
      submitting={working === "reject"}
      backDisabled={working !== null}
      onSubmit={() => void resolve("reject")}
      onBack={() => setRejecting(false)}
      input={{
        id: `${interaction.id}-reject-reason`,
        plainText: true,
        value: reason,
        onChange: setReason,
        placeholder: "Add a short note",
        disabled: working !== null,
      }}
    />
  ) : null;

  return (
    <div>
      {(!coordinator || interaction.payload.tasks.length > 1) ? <p className="text-sm leading-5 text-foreground">Select the tasks to create.</p> : null}
      {interaction.payload.tasks.length > 10 ? (
        <label className="relative mt-3 block">
          <Search
            className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter suggested tasks"
            aria-label="Filter suggested tasks"
            className="pl-8"
          />
        </label>
      ) : null}
      <ul
        className="mt-2 max-h-(--sz-28dvh) overflow-y-auto scrollbar-auto-hide"
        aria-label="Suggested tasks"
      >
        {visibleRoots.map((node) => (
          <SuggestedTaskRow
            key={node.task.clientKey}
            node={node}
            selected={selected}
            onToggle={toggle}
            onInspect={(target) => setInspectedClientKey(target.task.clientKey)}
            agentMap={agentMap}
            currentUserId={currentUserId}
            userLabelMap={userLabelMap}
            userProfileMap={userProfileMap}
          />
        ))}
      </ul>
      <SuggestedTaskDetailDialog
        node={inspectedNode}
        parentTitle={inspectedParentTitle}
        onOpenChange={(open) => {
          if (!open) setInspectedClientKey(null);
        }}
        onInspectNode={(target) => setInspectedClientKey(target.task.clientKey)}
        selected={
          inspectedNode ? selected.has(inspectedNode.task.clientKey) : false
        }
        onToggleSelection={(target) => toggle(target)}
        selectionDisabled={working !== null}
        agentMap={agentMap}
        currentUserId={currentUserId}
        userLabelMap={userLabelMap}
        userProfileMap={userProfileMap}
        externalReferences={externalReferences}
      />
      {rejecting && !takeover ? (
        <div className="mt-3 space-y-1.5">
          <label
            htmlFor={`${interaction.id}-reject-reason`}
            className="text-xs font-medium text-foreground"
          >
            {coordinator ? "What should change?" : "Why should these tasks change? (optional)"}
          </label>
          <Textarea
            id={`${interaction.id}-reject-reason`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Add a short note"
            className={TAKEOVER_TEXTAREA_CLASS}
            autoFocus
          />
        </div>
      ) : null}
      {takeover && !rejecting ? <UnsentNote text={reason} /> : null}
      {reasonField ? null : <InteractionActionError message={actionError} />}
      {coordinator && interaction.payload.tasks.length > 1 ? (
        <p className="mt-3 text-xs text-muted-foreground">{selected.size} of {interaction.payload.tasks.length} selected</p>
      ) : null}
      {reasonField ?? <ActionRow
        hint={coordinator ? null : `${selected.size} of ${interaction.payload.tasks.length} selected`}
      >
        {rejecting ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null}
              onClick={() => setRejecting(false)}
            >
              {coordinator ? "Cancel" : "Back"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={working !== null || !onRejectInteraction || (coordinator && !reason.trim())}
              onClick={() => void resolve("reject")}
            >
              {working === "reject" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : null}
              {coordinator ? "Request revision" : "Send back"}
            </Button>
          </>
        ) : (
          <>
            {coordinator ? <Button type="button" size="sm" variant="ghost" disabled={working !== null || !onRejectInteraction}
              onClick={() => { setReason(""); void resolve("reject", ""); }}>Reject</Button> : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={working !== null || !onRejectInteraction}
              onClick={() => openTakeoverField(() => setRejecting(true))}
            >
              {coordinator ? "Revise…" : "Revise"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                working !== null || selected.size === 0 || !onAcceptInteraction
              }
              onClick={() => void resolve("accept")}
            >
              {working === "accept" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : null}
              {coordinator ? "Create" : "Create selected"}
            </Button>
          </>
        )}
      </ActionRow>}
    </div>
  );
}

type VerdictDraft = {
  verdict: RequestItemVerdictValue;
  reason: string;
  confirmed?: boolean;
};

function ItemVerdictsCard({
  interaction,
  onSubmitInteractionVerdicts,
  externalReferences,
  errorMessage,
  draftKey,
}: {
  interaction: RequestItemVerdictsInteraction;
  onSubmitInteractionVerdicts?: SharedInteractionProps["onSubmitInteractionVerdicts"];
  externalReferences?: SharedInteractionProps["externalReferences"];
  errorMessage: (error: unknown) => string;
  draftKey?: string;
}) {
  const takeoverActions = useTaskChatComposerTakeoverActions();
  const items = interaction.payload.items;
  const resolvedById = useMemo(
    () =>
      new Map((interaction.result?.items ?? []).map((item) => [item.id, item])),
    [interaction.result],
  );
  const firstPendingIndex = Math.max(
    items.findIndex((item) => !resolvedById.has(item.id)),
    0,
  );
  const restored = draftKey
    ? loadStructuredDraft<{
        page: number;
        drafts: Array<[string, VerdictDraft]>;
        unsentReasons?: Array<[string, VerdictDraft]>;
      }>(draftKey, { page: firstPendingIndex, drafts: [] })
    : null;
  const [page, setPage] = useState(restored?.page ?? firstPendingIndex);
  const [drafts, setDrafts] = useState<Map<string, VerdictDraft>>(
    () => new Map(restored?.drafts ?? []),
  );
  // Reasons whose verdict was taken back with Back to message.
  const [unsentReasons, setUnsentReasons] = useState<ReadonlyMap<string, VerdictDraft>>(
    () => new Map(restored?.unsentReasons ?? []),
  );
  const itemLabelRef = useRef<HTMLParagraphElement>(null);
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const enabledVerdicts = interaction.payload.verdicts ?? ["approve", "reject"];
  const requireReasonOn = new Set(
    interaction.payload.requireReasonOn ?? ["reject"],
  );

  useEffect(
    () =>
      setPage((current) => Math.min(current, Math.max(items.length - 1, 0))),
    [items.length],
  );
  useEffect(() => {
    setDrafts((current) => {
      const next = new Map(current);
      let changed = false;
      for (const id of resolvedById.keys()) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : current;
    });
    const nextPending = items.findIndex(
      (candidate) => !resolvedById.has(candidate.id),
    );
    if (nextPending >= 0) setPage(nextPending);
  }, [items, resolvedById]);
  useEffect(() => {
    if (draftKey) saveStructuredDraft(draftKey, { page, drafts: [...drafts], unsentReasons: [...unsentReasons] });
  }, [draftKey, drafts, page, unsentReasons]);
  const item = items[page];
  if (!item)
    return (
      <p className="text-sm text-muted-foreground">
        No review items were provided.
      </p>
    );
  const resolved = resolvedById.get(item.id);
  const draft = drafts.get(item.id);
  const itemHref = itemVerdictHref(item, interaction);
  const rejectionNeedsConfirmation = Boolean(
    !resolved &&
    draft &&
    requireReasonOn.has(draft.verdict) &&
    (!draft.reason.trim() || draft.confirmed === false),
  );

  function advance() {
    setPage((current) => Math.min(current + 1, items.length - 1));
  }

  function setVerdict(verdict: RequestItemVerdictValue) {
    const saveVerdict = () => setDrafts((current) => {
      const next = new Map(current);
      const existing = next.get(item.id) ?? unsentReasons.get(item.id);
      next.set(item.id, {
        verdict,
        reason: existing?.verdict === verdict ? existing.reason : "",
        confirmed: !requireReasonOn.has(verdict),
      });
      return next;
    });
    if (requireReasonOn.has(verdict)) openTakeoverField(saveVerdict);
    else {
      saveVerdict();
      advance();
    }
  }

  function takeBackVerdict() {
    if (draft) setUnsentReasons((current) => new Map(current).set(item.id, draft));
    setDrafts((current) => {
      const next = new Map(current);
      next.delete(item.id);
      return next;
    });
  }

  function setReason(reason: string) {
    setDrafts((current) => {
      const next = new Map(current);
      const existing = next.get(item.id);
      if (existing)
        next.set(item.id, { ...existing, reason, confirmed: false });
      return next;
    });
  }

  function confirmRejectionReason() {
    if (!draft?.reason.trim()) return;
    setDrafts((current) => {
      const next = new Map(current);
      const existing = next.get(item.id);
      if (existing) next.set(item.id, { ...existing, confirmed: true });
      return next;
    });
    advance();
    if (takeoverActions) itemLabelRef.current?.focus();
  }

  async function submit() {
    if (!onSubmitInteractionVerdicts) return;
    const verdicts = [...drafts].map(([id, value]) => ({
      id,
      verdict: value.verdict,
      ...(value.reason.trim() ? { reason: value.reason.trim() } : {}),
    }));
    if (
      verdicts.length === 0 ||
      verdicts.some(
        (entry) => requireReasonOn.has(entry.verdict) && !entry.reason,
      )
    )
      return;
    setWorking(true);
    setActionError(null);
    try {
      await onSubmitInteractionVerdicts(interaction, verdicts);
      if (draftKey) clearDraft(draftKey);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setWorking(false);
    }
  }

  const allDraftsValid =
    drafts.size > 0 &&
    [...drafts.values()].every(
      (candidate) =>
        !requireReasonOn.has(candidate.verdict) ||
        Boolean(candidate.reason.trim() && candidate.confirmed !== false),
    );

  const reasonField = takeoverActions && draft && rejectionNeedsConfirmation ? (
    <TaskChatComposerTakeoverField
      fieldKey={item.id}
      label={interaction.payload.reasonLabel ?? "Reason"}
      summary={item.label}
      submitLabel="Submit rejection reason"
      submitDisabled={!draft.reason.trim() || working}
      backDisabled={working}
      onSubmit={confirmRejectionReason}
      onBack={takeBackVerdict}
      input={{
        id: `${interaction.id}-${item.id}-reason`,
        plainText: true,
        value: draft.reason,
        onChange: setReason,
        placeholder: "Add a short reason",
        disabled: working,
      }}
    />
  ) : null;

  return (
    <div>
      <div className="mb-2 flex items-center text-xs text-muted-foreground">
        <span>{drafts.size + resolvedById.size} decided</span>
        <TaskChatComposerTakeoverControls>
          <nav
            className="flex shrink-0 items-center gap-1"
            aria-label="Item pagination"
          >
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Previous item"
              disabled={working || page === 0}
              onClick={() => setPage((current) => current - 1)}
            >
              <ChevronLeft aria-hidden />
            </Button>
            <span className="min-w-10 text-center tabular-nums">
              {page + 1} of {items.length}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Next item"
              disabled={
                working ||
                page === items.length - 1 ||
                rejectionNeedsConfirmation
              }
              onClick={() => setPage((current) => current + 1)}
            >
              <ChevronRight aria-hidden />
            </Button>
          </nav>
        </TaskChatComposerTakeoverControls>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p ref={itemLabelRef} tabIndex={-1} className="text-sm font-medium leading-5 text-foreground outline-none">
            {item.label}
          </p>
          {item.description ? (
            <p className="text-xs leading-4 text-muted-foreground">
              {item.description}
            </p>
          ) : null}
        </div>
        {itemHref && !itemHref.startsWith("/api/") && (itemHref.startsWith("/") || itemHref.startsWith("#")) ? (
          <Link to={itemHref} disableIssueQuicklook className="text-xs font-medium text-primary hover:underline">Open</Link>
        ) : itemHref ? (
          <a
            href={itemHref}
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-primary hover:underline"
          >
            Open
          </a>
        ) : null}
      </div>
      {item.previewMarkdown ? (
        <div className="mt-2 rounded-sm bg-muted/40 px-2.5 py-2 text-xs">
          <MarkdownBody externalReferences={externalReferences}>
            {item.previewMarkdown}
          </MarkdownBody>
        </div>
      ) : null}
      {resolved ? (
        <p className="mt-3 inline-flex rounded-sm border border-border px-2 py-1 text-xs capitalize text-muted-foreground">
          {resolved.verdict}
          {resolved.reason ? ` · ${resolved.reason}` : ""}
        </p>
      ) : (
        <div
          className="mt-3 flex flex-wrap gap-1.5"
          role="group"
          aria-label={`Verdict for ${item.label}`}
        >
          {enabledVerdicts.map((verdict) => (
            <Button
              key={verdict}
              type="button"
              size="sm"
              variant="outline"
              aria-pressed={draft?.verdict === verdict}
              onClick={() => setVerdict(verdict)}
              className={cn(
                "min-w-24 justify-center capitalize",
                verdict === "approve" &&
                  (draft?.verdict === verdict
                    ? uiStyle("border-emerald-500/60 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300", "border-success/30 bg-success-surface text-success hover:bg-success/15")
                    : uiStyle("border-emerald-500/35 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300", "border-success/30 text-success hover:bg-success/15")),
                verdict === "reject" &&
                  (draft?.verdict === verdict
                    ? "border-destructive/60 bg-destructive/15 text-destructive hover:bg-destructive/20"
                    : "border-destructive/35 text-destructive hover:bg-destructive/10"),
              )}
            >
              {verdict === "approve" ? (
                <Check aria-hidden className="h-4 w-4" />
              ) : null}
              {verdict === "reject" ? (
                <X aria-hidden className="h-4 w-4" />
              ) : null}
              {verdict}
            </Button>
          ))}
        </div>
      )}
      {takeoverActions && !resolved && !reasonField ? (
        draft?.reason
          ? <p className="mt-2 truncate text-xs text-muted-foreground">{interaction.payload.reasonLabel ?? "Reason"}: {draft.reason}</p>
          : draft ? null : <UnsentNote text={unsentReasons.get(item.id)?.reason} />
      ) : null}
      {!takeoverActions && !resolved && draft && requireReasonOn.has(draft.verdict) ? (
        <div className="mt-2 space-y-1.5">
          <label
            htmlFor={`${interaction.id}-${item.id}-reason`}
            className="text-xs font-medium text-foreground"
          >
            {interaction.payload.reasonLabel ?? "Reason"}
          </label>
          <Textarea
            id={`${interaction.id}-${item.id}-reason`}
            value={draft.reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Add a short reason"
            className={TAKEOVER_TEXTAREA_CLASS}
            autoFocus
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!draft.reason.trim() || working}
              onClick={confirmRejectionReason}
            >
              Submit rejection reason
            </Button>
          </div>
        </div>
      ) : null}
      {interaction.payload.detailsMarkdown ? (
        <Details>
          <MarkdownBody externalReferences={externalReferences}>
            {interaction.payload.detailsMarkdown}
          </MarkdownBody>
        </Details>
      ) : null}
      <InteractionActionError message={actionError} />
      {reasonField ?? <ActionRow>
        {takeoverActions?.skipButton}
        <Button
          type="button"
          size="sm"
          disabled={!allDraftsValid || working || !onSubmitInteractionVerdicts}
          onClick={() => void submit()}
        >
          {working ? (
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          ) : null}
          {drafts.size > 0 ? `Apply ${drafts.size}` : "Apply decisions"}
        </Button>
      </ActionRow>}
    </div>
  );
}

export function TaskChatCompactInteractionCard({
  interaction,
  planDocument,
  showPlanPreview = true,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
  onAcceptInteraction,
  onRejectInteraction,
  onSubmitInteractionAnswers,
  onCancelInteraction,
  onSubmitInteractionVerdicts,
  onSubmitInteractionDecision,
  onAcceptRoutineTemplateOffer,
  onDeclineRoutineTemplateOffer,
  onUndoDeclineRoutineTemplateOffer,
  onUploadImage,
  externalReferences,
  presentation = "timeline",
  draftKey,
  mentions,
}: TaskChatCompactInteractionCardProps) {
  const { enabled: coordinatorEnabled } = useCoordinatorWorkspaceEnabled();
  const questionKey = interaction.kind === "ask_user_questions" ? interactionQuestionDraftKey(interaction, currentUserId) : undefined;
  useEffect(() => {
    if (interaction.status !== "pending") retireQuestionDraft(questionKey);
  }, [questionKey, interaction.status]);
  const creatorLabel = interaction.createdByAgentId
    ? agentMap?.get(interaction.createdByAgentId)?.name
    : interaction.createdByUserId
      ? interaction.createdByUserId === currentUserId
        ? "You"
        : userLabelMap?.get(interaction.createdByUserId)
      : null;
  const addresseeLabel = interaction.addresseeAgentId
    ? agentMap?.get(interaction.addresseeAgentId)?.name
    : interaction.addresseeUserId
      ? interaction.addresseeUserId === currentUserId
        ? "You"
        : (userLabelMap?.get(interaction.addresseeUserId) ??
          interaction.addresseeUserId)
      : null;
  const audience = describeInteractionAudience({
    interaction,
    creatorLabel,
    addresseeLabel,
  });
  const errorMessage = (error: unknown) =>
    interactionResolutionErrorMessage(error, audience);
  const audienceLabel =
    interaction.status === "pending" && !audience.isOpen
      ? audience.shortSummary
      : null;
  const isResolvedPlanReview =
    showPlanPreview &&
    interaction.status !== "pending" &&
    interaction.kind === "request_confirmation" &&
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.key === "plan";

  if (coordinatorEnabled && interaction.kind === "suggest_tasks") {
    return <CoordinatorTaskCommitment interaction={interaction}>
      {interaction.status === "pending" ? <div className="p-4 space-y-3">
        <h3 className="text-sm font-medium text-foreground">Suggested Task</h3>
        {audienceLabel ? <p className="text-xs text-muted-foreground">{audienceLabel}</p> : null}
        <SuggestedTasksCard interaction={interaction} agentMap={agentMap} currentUserId={currentUserId}
          userLabelMap={userLabelMap} userProfileMap={userProfileMap} externalReferences={externalReferences}
          onAcceptInteraction={onAcceptInteraction} onRejectInteraction={onRejectInteraction}
          errorMessage={errorMessage} draftKey={draftKey} coordinator />
      </div> : <div className="p-4"><ReceiptDisclosure interaction={interaction} externalReferences={externalReferences} compact /></div>}
    </CoordinatorTaskCommitment>;
  }

  if (coordinatorEnabled && presentation === "timeline" && ["accepted", "answered", "rejected"].includes(interaction.status)
    && interaction.kind !== "connection_intent"
    && interaction.kind !== "recommend_routine_template"
    && interaction.kind !== "request_item_verdicts"
    && interaction.kind !== "request_decision_view"
    && !(interaction.kind === "request_confirmation" && (interaction.payload.toolAction || interaction.payload.secretProposal || interaction.payload.connectionAuthorization || interaction.payload.projectGitAuthorization))) {
    return <CoordinatorInteractionReceipt interaction={interaction} />;
  }

  if (interaction.kind === "request_decision_view") {
    return (
      <DecisionViewCard
        interaction={interaction}
        presentation={presentation}
        onSubmitDecision={onSubmitInteractionDecision}
        onCancelDecision={onCancelInteraction}
      />
    );
  }

  if (interaction.kind === "suggest_routine") {
    return <RoutineSuggestionCard interaction={interaction} />;
  }

  if (interaction.kind === "recommend_routine_template") {
    return (
      <ConnectedRoutineTemplateOfferCard
        interaction={interaction}
        onAcceptRoutineTemplateOffer={onAcceptRoutineTemplateOffer}
        onDeclineRoutineTemplateOffer={onDeclineRoutineTemplateOffer}
        onUndoDeclineRoutineTemplateOffer={onUndoDeclineRoutineTemplateOffer}
      />
    );
  }

  if (interaction.kind === "propose_responsibility_bar") {
    return <BarProposalCard interaction={interaction} />;
  }
  if (interaction.kind === "propose_automation") {
    return <AutomationProposalCard interaction={interaction} />;
  }
  if (interaction.kind === "propose_dashboard_changes") {
    return <DashboardChangesCard interaction={interaction} />;
  }

  if (interaction.kind === "connection_intent") {
    return (
        <ConnectionIntentInteractionBody
          interaction={interaction}
          currentUserId={currentUserId}
          addresseeLabel={addresseeLabel ?? "the addressed user"}
          addresseeName={interaction.addresseeUserId ? userLabelMap?.get(interaction.addresseeUserId) : undefined}
        />
    );
  }

  if (presentation === "timeline" && interaction.status !== "pending") {
    return (
      <>
        {isResolvedPlanReview ? (
          <div className="mb-2">
            <PlanReviewPreview
              interaction={interaction}
              planDocument={planDocument}
            />
          </div>
        ) : null}
        <ReceiptDisclosure
          interaction={interaction}
          externalReferences={externalReferences}
          compact
        />
      </>
    );
  }

  return (
    <InteractionShell
      interaction={interaction}
      audienceLabel={audienceLabel}
      presentation={presentation}
    >
      {interaction.status !== "pending" ? (
        <ReceiptDisclosure
          interaction={interaction}
          externalReferences={externalReferences}
        />
      ) : interaction.kind === "ask_user_questions" ? (
        <InteractionQuestionForm
          draftView="task"
          interaction={interaction}
          onSubmitInteractionAnswers={onSubmitInteractionAnswers}
          onCancelInteraction={
            presentation === "timeline" ? onCancelInteraction : undefined
          }
          errorMessage={errorMessage}
          draftKey={questionKey}
          onUploadImage={onUploadImage}
          mentions={mentions}
        />
      ) : interaction.kind === "request_confirmation" && interaction.payload.projectGitAuthorization ? (
        <ProjectGitAuthorizationRequestCard interaction={interaction} externalReferences={externalReferences}
          onAccept={onAcceptInteraction ? grantId => onAcceptInteraction(interaction, undefined, [grantId]) : undefined}
          onReject={onRejectInteraction ? () => onRejectInteraction(interaction) : undefined} />
      ) : interaction.kind === "request_confirmation" ? (
        <ConfirmationCard
          interaction={interaction}
          planDocument={planDocument}
          onAcceptInteraction={onAcceptInteraction}
          onRejectInteraction={onRejectInteraction}
          externalReferences={externalReferences}
          errorMessage={errorMessage}
          draftKey={draftKey}
          showPlanPreview={showPlanPreview && presentation === "timeline"}
          onUploadImage={onUploadImage}
          mentions={mentions}
        />
      ) : interaction.kind === "request_checkbox_confirmation" ? (
        <CheckboxConfirmationCard
          interaction={interaction}
          onAcceptInteraction={onAcceptInteraction}
          onRejectInteraction={onRejectInteraction}
          externalReferences={externalReferences}
          errorMessage={errorMessage}
          draftKey={draftKey}
        />
      ) : interaction.kind === "suggest_tasks" ? (
        <SuggestedTasksCard
          interaction={interaction}
          agentMap={agentMap}
          currentUserId={currentUserId}
          userLabelMap={userLabelMap}
          userProfileMap={userProfileMap}
          externalReferences={externalReferences}
          onAcceptInteraction={onAcceptInteraction}
          onRejectInteraction={onRejectInteraction}
          errorMessage={errorMessage}
          draftKey={draftKey}
        />
      ) : (
        <ItemVerdictsCard
          interaction={interaction}
          onSubmitInteractionVerdicts={onSubmitInteractionVerdicts}
          externalReferences={externalReferences}
          errorMessage={errorMessage}
          draftKey={draftKey}
        />
      )}
    </InteractionShell>
  );
}
