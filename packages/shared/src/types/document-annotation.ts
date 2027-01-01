import type {
  DocumentAnnotationAnchorConfidence,
  DocumentAnnotationAnchorState,
  DocumentAnnotationCommentReactionName,
  DocumentAnnotationThreadKind,
  DocumentAnnotationThreadStatus,
  DocumentSuggestionOutcome,
  IssueCommentAuthorType,
  IssueThreadInteractionContinuationPolicy,
  IssueThreadInteractionKind,
  IssueThreadInteractionStatus,
} from "../constants.js";

export interface DocumentTextPosition {
  sourceStart: number;
  sourceEnd: number;
}

export interface DocumentTextProjection {
  source: string;
  text: string;
  positions: DocumentTextPosition[];
}

export interface DocumentTextRange {
  text: string;
  normalizedStart: number;
  normalizedEnd: number;
  markdownStart: number;
  markdownEnd: number;
}

export interface DocumentAnnotationTextQuoteSelector {
  exact: string;
  prefix: string;
  suffix: string;
}

export interface DocumentAnnotationTextPositionSelector {
  normalizedStart: number;
  normalizedEnd: number;
  markdownStart: number;
  markdownEnd: number;
}

export interface DocumentAnnotationAnchorSelector {
  quote: DocumentAnnotationTextQuoteSelector;
  position: DocumentAnnotationTextPositionSelector;
}

export interface DocumentAnnotationAnchorSnapshot {
  selectedText: string;
  prefixText: string;
  suffixText: string;
  normalizedStart: number;
  normalizedEnd: number;
  markdownStart: number;
  markdownEnd: number;
}

export interface DocumentSuggestionPatch {
  original: string;
  replacement: string;
  prefix: string;
  suffix: string;
  start: number;
}

export interface DocumentAnnotationThread {
  id: string;
  companyId: string;
  issueId: string | null;
  routineId?: string | null;
  recordId?: string | null;
  documentId: string;
  documentKey: string;
  kind?: DocumentAnnotationThreadKind;
  suggestion?: DocumentSuggestionPatch | null;
  suggestionOutcome?: DocumentSuggestionOutcome | null;
  status: DocumentAnnotationThreadStatus;
  anchorState: DocumentAnnotationAnchorState;
  anchorConfidence: DocumentAnnotationAnchorConfidence;
  originalRevisionId: string | null;
  originalRevisionNumber: number;
  currentRevisionId: string | null;
  currentRevisionNumber: number;
  selectedText: string;
  prefixText: string;
  suffixText: string;
  normalizedStart: number;
  normalizedEnd: number;
  markdownStart: number;
  markdownEnd: number;
  anchorSelector: DocumentAnnotationAnchorSelector;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  resolvedByAgentId: string | null;
  resolvedByUserId: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DocumentQuestion {
  agentId: string;
  state: "working" | "answered" | "unanswered" | "unsent";
}

export interface DocumentAnnotationComment {
  id: string;
  companyId: string;
  threadId: string;
  issueId: string | null;
  routineId?: string | null;
  recordId?: string | null;
  documentId: string;
  body: string;
  authorType: IssueCommentAuthorType;
  authorAgentId: string | null;
  authorUserId: string | null;
  createdByRunId: string | null;
  issueCommentId?: string | null;
  askedAgentId?: string | null;
  chatCommentId?: string | null;
  answerCommentId?: string | null;
  question?: DocumentQuestion;
  reactions?: DocumentAnnotationCommentReactionSummary[];
  createdAt: Date;
  updatedAt: Date;
}

export interface DocumentAnnotationCommentReactionActor {
  actorType: "agent" | "user";
  agentId: string | null;
  userId: string | null;
}

export interface DocumentAnnotationCommentReactionSummary {
  reaction: DocumentAnnotationCommentReactionName;
  count: number;
  reactedByMe: boolean;
  actors: DocumentAnnotationCommentReactionActor[];
}

export interface DocumentAnnotationAnchorRemapSnapshot {
  id: string;
  companyId: string;
  threadId: string;
  documentId: string;
  fromRevisionId: string | null;
  fromRevisionNumber: number | null;
  toRevisionId: string | null;
  toRevisionNumber: number;
  previousAnchor: DocumentAnnotationAnchorSnapshot;
  nextAnchor: DocumentAnnotationAnchorSnapshot | null;
  anchorState: DocumentAnnotationAnchorState;
  anchorConfidence: DocumentAnnotationAnchorConfidence;
  failureReason: string | null;
  createdAt: Date;
}

export interface DocumentAnnotationThreadWithComments extends DocumentAnnotationThread {
  comments: DocumentAnnotationComment[];
}

export interface CreateDocumentAnnotationThreadRequest {
  baseRevisionId: string;
  baseRevisionNumber: number;
  kind?: DocumentAnnotationThreadKind;
  selector?: DocumentAnnotationAnchorSelector;
  suggestion?: DocumentSuggestionPatchInput;
  body?: string;
  issueCommentId?: string | null;
  askedAgentId?: string;
}

export interface DocumentSuggestionPatchInput {
  original: string;
  replacement: string;
  prefix?: string;
  suffix?: string;
  start?: number;
}

export interface AcceptedDocumentSuggestion {
  id: string;
  original: string;
  replacement: string;
  start: number;
}

export interface CreateDocumentAnnotationCommentRequest {
  body: string;
  issueCommentId?: string | null;
  askedAgentId?: string;
}

export interface UpdateDocumentAnnotationThreadRequest {
  status?: DocumentAnnotationThreadStatus;
  suggestion?: DocumentSuggestionPatchInput;
  suggestionOutcome?: "rejected" | "withdrawn";
}

export interface PlanReviewContextAuthor {
  type: IssueCommentAuthorType;
  id: string | null;
}

export interface PlanReviewContextComment {
  id: string;
  threadId: string;
  body: string;
  bodyTruncated: boolean;
  author: PlanReviewContextAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface PlanReviewContextThread {
  id: string;
  documentKey: string;
  documentId: string;
  status: DocumentAnnotationThreadStatus;
  revisionId: string | null;
  revisionNumber: number;
  anchorState: DocumentAnnotationAnchorState;
  anchorConfidence: DocumentAnnotationAnchorConfidence;
  kind?: DocumentAnnotationThreadKind;
  suggestedReplacement?: string;
  suggestedReplacementTruncated?: boolean;
  selectedText: string;
  selectedTextTruncated: boolean;
  prefixText: string;
  prefixTextTruncated: boolean;
  suffixText: string;
  suffixTextTruncated: boolean;
  author: PlanReviewContextAuthor;
  commentCount: number;
  comments: PlanReviewContextComment[];
  commentsTruncated: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PlanReviewInteractionTargetContext {
  issueId: string;
  documentId: string | null;
  key: string;
  revisionId: string | null;
  revisionNumber: number | null;
}

export interface PlanReviewInteractionResultContext {
  outcome: string | null;
  reason: string | null;
  commentId: string | null;
}

export interface PlanReviewInteractionContext {
  id: string;
  kind: IssueThreadInteractionKind | string;
  status: IssueThreadInteractionStatus | string;
  continuationPolicy: IssueThreadInteractionContinuationPolicy | string;
  sourceCommentId: string | null;
  sourceRunId: string | null;
  target: PlanReviewInteractionTargetContext | null;
  acceptedTargetRevision: PlanReviewInteractionTargetContext | null;
  result: PlanReviewInteractionResultContext | null;
  resolvedAt: string | null;
}

export interface PlanReviewContext {
  documentKey: "plan";
  issueId: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number | null;
  threads: PlanReviewContextThread[];
  interaction: PlanReviewInteractionContext | null;
  totals: {
    openThreadCount: number;
    includedThreadCount: number;
    omittedThreadCount: number;
    commentCount: number;
    includedCommentCount: number;
    omittedCommentCount: number;
  };
  limits: {
    maxThreads: number;
    maxComments: number;
    maxBodyChars: number;
    maxTotalBodyChars: number;
    maxAnchorTextChars: number;
  };
  truncated: boolean;
}

export interface DocumentReviewContextDocument {
  documentKey: string;
  documentId: string;
  title: string | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number | null;
  threads: PlanReviewContextThread[];
  totals: PlanReviewContext["totals"];
  truncated: boolean;
}

export interface DocumentReviewContext {
  issueId: string;
  documents: DocumentReviewContextDocument[];
  totals: PlanReviewContext["totals"];
  limits: PlanReviewContext["limits"];
  truncated: boolean;
}
