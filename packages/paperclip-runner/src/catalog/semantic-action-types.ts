export type PaperclipSemanticActionId =
  | "search_api"
  | "call_api"
  | "set_task_title"
  | "send_chat_message"
  | "set_task_monitor"
  | "schedule_timer"
  | "list_task_timers"
  | "cancel_task_timer"
  | "get_task_context"
  | "get_task_history"
  | "list_documents"
  | "read_document"
  | "list_document_revisions"
  | "report_progress"
  | "answer_status_question"
  | "write_document"
  | "request_human_input"
  | "register_deliverable"
  | "finish_task"
  | "block_task"
  | "request_review"
  | "list_agents"
  | "hire_agent"
  | "get_agent"
  | "search_tasks"
  | "list_approvals"
  | "get_approval"
  | "get_approval_context"
  | "get_workspace_runtime"
  | "control_workspace_service"
  | "reassign_task"
  | "set_dependencies"
  | "create_skill"
  | "update_skill"
  | "get_workspace"
  | "list_workspaces"
  | "select_workspace"
  | "prepare_repository"
  | "create_project"
  | "list_project_repositories"
  | "list_projects"
  | "list_responsibilities"
  | "get_responsibility"
  | "find_responsibilities_for"
  | "create_area"
  | "update_area"
  | "delete_area"
  | "create_responsibility"
  | "update_responsibility"
  | "delete_responsibility"
  | "file_under_responsibility"
  | "remove_from_responsibility"
  | "list_routines"
  | "update_routine"
  | "search_routine_templates"
  | "get_routine_template"
  | "recommend_routine_template"
  | "create_routine_template"
  | "update_skill_details"
  | "list_record_databases"
  | "get_record_database"
  | "create_record_database"
  | "update_record_database"
  | "query_records"
  | "get_record"
  | "upsert_record"
  | "update_record"
  | "attach_record_file"
  | "upsert_requirement"
  | "set_record_requirements"
  | "inspect_work_frontier"
  | "create_coordinated_tasks"
  | "create_task"
  | "request_approval"
  | "decide_approval"
  | "comment_on_approval"
  | "schedule_wake";

export type PaperclipSemanticActionPlacement = "always" | "optional";
export type PaperclipSemanticActionMode =
  "standard" | "ask" | "planning" | "skill_test";
export type PaperclipSemanticActionEffect = "read" | "write" | "governance";

export type PaperclipJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly PaperclipJsonValue[]
  | { readonly [key: string]: PaperclipJsonValue };

/** The JSON Schema subset used by the v1 semantic action catalog. */
export interface PaperclipJsonSchema {
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, PaperclipJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | PaperclipJsonSchema;
  readonly items?: PaperclipJsonSchema;
  readonly enum?: readonly PaperclipJsonValue[];
  readonly const?: PaperclipJsonValue;
  readonly oneOf?: readonly PaperclipJsonSchema[];
  readonly anyOf?: readonly PaperclipJsonSchema[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly pattern?: string;
  readonly format?: string;
  readonly default?: PaperclipJsonValue;
}

/**
 * A transport-neutral declaration. Catalog membership never grants discovery
 * or invocation authority; a run-scoped authorization layer must do that.
 */
export interface PaperclipSemanticActionDescriptor {
  readonly schema: "paperclip.semantic-action.v1";
  readonly operationId: PaperclipSemanticActionId;
  readonly version: 1;
  readonly title: string;
  readonly description: string;
  readonly placement: PaperclipSemanticActionPlacement;
  readonly effect: PaperclipSemanticActionEffect;
  readonly requiredClaims: readonly string[];
  readonly allowedModes: readonly PaperclipSemanticActionMode[];
  readonly allowedRoles?: readonly string[];
  readonly inputSchema: PaperclipJsonSchema;
  readonly outputSchema: PaperclipJsonSchema;
}
