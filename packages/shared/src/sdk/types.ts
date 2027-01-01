import type { IssuePriority, IssueStatus } from "../constants.js";
import type {
  CompanyRecordDetail,
  CreateCompanyRecordDto,
  CreateRecordColumnDto,
  CreateRecordDatabaseDto,
  CreateRecordViewDto,
  IssueLinkedRecordSummary,
  LinkRecordIssueDto,
  ListCompanyRecordsQueryDto,
  ListRecordDatabasesResponse,
  ModifyRecordRelationsDto,
  PutRecordDatabasePermissionsDto,
  PutRecordDocumentBodyDto,
  PutRecordDocumentBodyResponse,
  QueryCompanyRecordsDto,
  QueryCompanyRecordsResponse,
  RecordColumn,
  RecordDatabaseDetail,
  RecordDatabasePermissionsResponse,
  RecordView,
  RenameRecordDatabaseFolderDto,
  RenameRecordDatabaseFolderResponse,
  UpdateCompanyRecordDto,
  UpdateRecordColumnDto,
  UpdateRecordDatabaseDto,
  UpdateRecordViewDto,
  UpsertCompanyRecordDto,
  UpsertCompanyRecordResponse,
} from "../types/records.js";
import type {
  BoardEventType,
  BoardEventView,
  BatchCreateIssuesResult,
  ChannelMemberInput,
  ChannelMemberView,
  ChannelPage,
  ChannelPostInput,
  ChannelView,
  ClaimableTaskStatus,
  ClientScopes,
  CommentView,
  CompanySchemaView,
  CreateChannelInput,
  CreateCompanySchemaInput,
  HeadlessIssueView,
  InteractionView,
  KvLabelMutation,
  OneLineAskInput,
  OneLineConfirmInput,
  PlanTaskInput,
  SchemaBlock,
  SchedulePostInput,
  ScheduleView,
  TaskAssignInput,
  TaskCancelInput,
  TaskClaimAssigneeMode,
  TaskClaimView,
  TaskCompleteInput,
  TaskDependenciesMutationInput,
  TaskDependenciesView,
  TaskHandoffInput,
  TaskReleaseInput,
  TaskReopenInput,
  ThreadDetailView,
  UpdateChannelInput,
  WhoAmIView,
} from "../headless/index.js";

export interface PaperclipErrorInit {
  status: number;
  code: string;
  message: string;
  next?: string[];
  details?: Record<string, unknown>;
}

export class PaperclipError extends Error {
  readonly status: number;
  readonly code: string;
  readonly next?: string[];
  readonly details?: Record<string, unknown>;

  constructor(init: PaperclipErrorInit) {
    super(init.message);
    this.name = "PaperclipError";
    this.status = init.status;
    this.code = init.code;
    if (init.next !== undefined) {
      this.next = init.next;
    }
    if (init.details !== undefined) {
      this.details = init.details;
    }
  }
}

export interface PaperclipClientOptions {
  apiBase?: string;
  apiKey?: string;
  company?: string;
  profile?: string | null;
  scopes?: ClientScopes;
  fetch?: typeof globalThis.fetch;
  homeDir?: string;
}

export type PostInput = Omit<ChannelPostInput, "channel">;

export interface ReplyInput {
  body?: string;
  text?: string;
  labels?: Record<string, string>;
  blocks?: SchemaBlock[];
  schema?: { ref: string; data: Record<string, unknown> };
  after?: string;
  internal?: boolean;
  idempotencyKey?: string;
}

export interface ReadFilters {
  label?: string | string[];
  status?: IssueStatus | IssueStatus[];
  after?: string;
  limit?: number;
}

export interface CreateTaskInput {
  title?: string;
  text?: string;
  description?: string | null;
  projectId?: string | null;
  board?: boolean;
  priority?: IssuePriority;
  labels?: Record<string, string>;
  tagLabels?: string[];
  for?: string;
  assigneeAgentId?: string | null;
  resultSchema?: string;
  needs?: Array<string | { key: string }>;
  blocks?: SchemaBlock[];
  idempotencyKey?: string;
  sourceTrust?: string;
}

export interface TaskListFilters {
  channel?: string;
  state?: IssueStatus | IssueStatus[];
  status?: IssueStatus | IssueStatus[];
  label?: string | string[];
  assignee?: string;
  project?: string;
  ready?: boolean;
  after?: string;
  limit?: number;
}

export interface TaskClaimOptions {
  ready?: boolean;
  channel?: string;
  projectId?: string;
  label?: string | string[];
  labels?: string[];
  status?: ClaimableTaskStatus | ClaimableTaskStatus[];
  statuses?: ClaimableTaskStatus[];
  assignee?: TaskClaimAssigneeMode;
  lease?: string | number;
  leaseSec?: number;
  wait?: string | number;
  waitSec?: number;
  includeUntrusted?: boolean;
  signal?: AbortSignal;
}

export interface EventWaitFilters {
  channel?: string;
  issueId?: string;
  event?: BoardEventType | BoardEventType[];
  label?: string | string[];
  mentions?: string;
  schema?: string;
  after?: string;
  timeout?: string | number;
}

export interface EventStreamFilters {
  channel?: string;
  issueId?: string;
  event?: BoardEventType | BoardEventType[];
  label?: string | string[];
  mentions?: string;
  schema?: string;
  after?: string;
}

export interface ApproveRejectInput {
  answer?: string;
  note?: string;
  reason?: string;
  interactionId?: string;
}

export interface ClaimedTask {
  task: HeadlessIssueView;
  claimToken: string;
  claimEpoch: number;
  leaseExpiresAt: string;
  cursor: string;
  renew(lease?: string | number): Promise<TaskClaimView>;
  release(
    commentOrOpts?: string | Omit<TaskReleaseInput, "claimToken" | "claimEpoch">,
  ): Promise<{ released: boolean; cursor: string }>;
  handoff(
    opts: Omit<TaskHandoffInput, "claimToken" | "claimEpoch">,
  ): Promise<HeadlessIssueView>;
  complete(
    opts?: string | Omit<TaskCompleteInput, "claimToken" | "claimEpoch">,
  ): Promise<HeadlessIssueView>;
  fail(
    reason: string,
    opts?: { requeue?: boolean },
  ): Promise<HeadlessIssueView>;
  ask(
    question: string,
    opts?: Omit<OneLineAskInput, "question" | "claimToken">,
  ): Promise<InteractionView>;
  confirm(
    prompt: string,
    opts?: Omit<OneLineConfirmInput, "prompt" | "claimToken">,
  ): Promise<InteractionView>;
}

export interface ListRecordDatabasesSdkOptions {
  prefix?: string;
  search?: string;
  includeArchived?: boolean;
}

export interface AddRecordColumnResponse {
  column: RecordColumn;
  pairedColumn: RecordColumn | null;
  database: RecordDatabaseDetail;
}

export interface UpdateRecordColumnResponse {
  column: RecordColumn;
  database: RecordDatabaseDetail;
}

export interface PaperclipRecordDatabasesHandle {
  list(
    prefixOrOpts?: string | ListRecordDatabasesSdkOptions,
  ): Promise<ListRecordDatabasesResponse>;
  create(input: CreateRecordDatabaseDto): Promise<RecordDatabaseDetail>;
  get(
    dbRef: string,
    opts?: { includeArchivedColumns?: boolean },
  ): Promise<RecordDatabaseDetail>;
  update(
    dbRef: string,
    input: UpdateRecordDatabaseDto,
  ): Promise<RecordDatabaseDetail>;
  renameFolder(
    fromPrefixOrInput: string | RenameRecordDatabaseFolderDto,
    toPrefix?: string,
  ): Promise<RenameRecordDatabaseFolderResponse>;
  addColumn(
    dbRef: string,
    input: CreateRecordColumnDto,
  ): Promise<AddRecordColumnResponse>;
  updateColumn(
    dbRef: string,
    colRef: string,
    input: UpdateRecordColumnDto,
  ): Promise<UpdateRecordColumnResponse>;
  listViews(dbRef: string): Promise<RecordView[]>;
  createView(
    dbRef: string,
    input: CreateRecordViewDto,
  ): Promise<RecordView>;
  updateView(
    dbRef: string,
    viewId: string,
    input: UpdateRecordViewDto,
  ): Promise<RecordView>;
  deleteView(
    dbRef: string,
    viewId: string,
  ): Promise<{ deleted: boolean; id: string }>;
  getPermissions(dbRef: string): Promise<RecordDatabasePermissionsResponse>;
  setPermissions(
    dbRef: string,
    input: PutRecordDatabasePermissionsDto,
  ): Promise<RecordDatabasePermissionsResponse>;
}

export interface PaperclipRecordsHandle {
  databases: PaperclipRecordDatabasesHandle;
  list(
    dbRef: string,
    query?: ListCompanyRecordsQueryDto,
  ): Promise<QueryCompanyRecordsResponse>;
  query(
    dbRef: string,
    input?: QueryCompanyRecordsDto,
  ): Promise<QueryCompanyRecordsResponse>;
  get(
    dbOrRecordId: string,
    recordRefOrOptions?: string | { includeArchived?: boolean },
    options?: { includeArchived?: boolean },
  ): Promise<CompanyRecordDetail>;
  create(
    dbRef: string,
    input: CreateCompanyRecordDto,
  ): Promise<CompanyRecordDetail>;
  upsert(
    dbRef: string,
    input: UpsertCompanyRecordDto,
  ): Promise<UpsertCompanyRecordResponse>;
  update(
    recordId: string,
    input: UpdateCompanyRecordDto,
  ): Promise<CompanyRecordDetail>;
  setBody(
    recordId: string,
    bodyOrInput: string | PutRecordDocumentBodyDto,
    opts?: Omit<PutRecordDocumentBodyDto, "body">,
  ): Promise<PutRecordDocumentBodyResponse>;
  linkRelations(
    recordId: string,
    input: ModifyRecordRelationsDto,
  ): Promise<CompanyRecordDetail>;
  unlinkRelations(
    recordId: string,
    input: ModifyRecordRelationsDto,
  ): Promise<CompanyRecordDetail>;
  linkTask(
    recordId: string,
    issueOrInput: string | LinkRecordIssueDto,
    opts?: Omit<LinkRecordIssueDto, "issueId">,
  ): Promise<CompanyRecordDetail>;
  unlinkTask(
    recordId: string,
    issueId: string,
  ): Promise<CompanyRecordDetail>;
  uploadAttachment(
    recordId: string,
    file: Blob | Uint8Array | ArrayBuffer,
    opts?: {
      filename?: string;
      contentType?: string;
      column?: string;
      metadata?: import("../types/records.js").RecordAttachmentMetadata;
      expectedGeneration?: number;
    },
  ): Promise<import("../types/records.js").UploadRecordAttachmentResponse>;
  updateAttachmentMetadata(
    recordId: string,
    attachmentId: string,
    input: import("../types/records.js").UpdateRecordAttachmentMetadataDto,
  ): Promise<import("../types/records.js").UpdateRecordAttachmentMetadataResponse>;
  removeAttachment(
    recordId: string,
    assetId: string,
    opts?: {
      column?: string;
      expectedGeneration?: number;
    },
  ): Promise<CompanyRecordDetail>;
  listForTask(issueId: string): Promise<IssueLinkedRecordSummary[]>;
}

export interface PaperclipHandle {
  as(profile: string | null, opts?: { scopes?: ClientScopes }): PaperclipHandle;
  whoami(): Promise<WhoAmIView>;
  records: PaperclipRecordsHandle;
  channels: {
    list(prefix?: string): Promise<ChannelView[]>;
    create(
      path: string,
      opts?: Omit<CreateChannelInput, "path">,
    ): Promise<ChannelView>;
    ensure(
      path: string,
      opts?: Omit<CreateChannelInput, "path">,
    ): Promise<ChannelView>;
    update(
      path: string,
      opts: Omit<UpdateChannelInput, "channel">,
    ): Promise<ChannelView>;
    members: {
      list(channel: string): Promise<ChannelMemberView[]>;
      add(
        channel: string,
        member: Omit<ChannelMemberInput, "channel">,
      ): Promise<ChannelMemberView>;
      remove(
        channel: string,
        member: Omit<ChannelMemberInput, "channel">,
      ): Promise<{ removed: boolean }>;
    };
  };
  post(
    channel: string,
    bodyOrOpts: string | PostInput,
    maybeOpts?: Omit<PostInput, "text">,
  ): Promise<HeadlessIssueView>;
  reply(
    id: string,
    bodyOrOpts: string | ReplyInput,
    maybeOpts?: Omit<ReplyInput, "body" | "text">,
  ): Promise<CommentView>;
  read(
    channelOrId: string,
    filters?: ReadFilters,
  ): Promise<ChannelPage | ThreadDetailView>;
  label(
    id: string,
    mutation: KvLabelMutation,
  ): Promise<{ id: string; kvLabels: Record<string, string>; cursor: string }>;
  tasks: {
    create(
      channelOrId: string,
      input?: string | CreateTaskInput,
      maybeOpts?: CreateTaskInput,
    ): Promise<HeadlessIssueView>;
    createPlan(
      channel: string,
      tasks: PlanTaskInput[],
      opts?: {
        projectId?: string | null;
        board?: boolean;
        idempotencyKey?: string;
      },
    ): Promise<BatchCreateIssuesResult>;
    list(
      filters?: TaskListFilters,
    ): Promise<{ items: HeadlessIssueView[]; cursor: string }>;
    claim(
      idOrReadyQuery?: string | TaskClaimOptions,
      opts?: TaskClaimOptions,
    ): Promise<ClaimedTask | null>;
    assign(
      id: string,
      assigneeOrOpts: string | null | TaskAssignInput,
      maybeOpts?: Omit<TaskAssignInput, "assignee">,
    ): Promise<HeadlessIssueView>;
    handoff(
      id: string,
      opts: TaskHandoffInput,
    ): Promise<HeadlessIssueView>;
    cancel(
      id: string,
      reasonOrOpts?: string | TaskCancelInput,
    ): Promise<HeadlessIssueView>;
    reopen(
      id: string,
      opts?: TaskReopenInput,
    ): Promise<HeadlessIssueView>;
    dependencies(id: string): Promise<TaskDependenciesView>;
    updateDependencies(
      id: string,
      mutation: TaskDependenciesMutationInput,
    ): Promise<TaskDependenciesView>;
  };
  ask(
    id: string,
    question: string,
    opts?: Omit<OneLineAskInput, "question">,
  ): Promise<InteractionView>;
  confirm(
    id: string,
    prompt: string,
    opts?: Omit<OneLineConfirmInput, "prompt">,
  ): Promise<InteractionView>;
  approve(id: string, opts?: ApproveRejectInput): Promise<InteractionView>;
  reject(id: string, opts?: ApproveRejectInput): Promise<InteractionView>;
  schemas: {
    list(): Promise<CompanySchemaView[]>;
    get(ref: string): Promise<CompanySchemaView>;
    create(
      input: CreateCompanySchemaInput,
    ): Promise<{ schema: CompanySchemaView; created: boolean }>;
  };
  schedule(
    target: string,
    opts: Omit<SchedulePostInput, "target">,
  ): Promise<ScheduleView>;
  schedules: {
    list(filters?: { target?: string }): Promise<ScheduleView[]>;
    cancel(id: string): Promise<{ cancelled: boolean }>;
  };
  wait(
    targetOrFilters?: string | EventWaitFilters,
    filters?: EventWaitFilters,
    opts?: { timeout?: string | number; signal?: AbortSignal },
  ): Promise<BoardEventView | null>;
  events(
    filters?: EventStreamFilters,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<BoardEventView>;
}
