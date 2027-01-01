import type {
  CreateDocumentAnnotationCommentRequest,
  CreateDocumentAnnotationThreadRequest,
  DocumentAnnotationComment,
  DocumentAnnotationCommentReactionName,
  DocumentAnnotationThread,
  DocumentAnnotationThreadStatus,
  DocumentAnnotationThreadWithComments,
  UpdateDocumentAnnotationThreadRequest,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export type DocumentAnnotationListFilter = "open" | "resolved" | "all";

export interface DocumentAnnotationListOptions extends RequestOptions {
  status?: DocumentAnnotationListFilter;
  includeComments?: boolean;
}

export type DocumentAnnotationTarget =
  | { kind: "issue"; issueId: string; documentKey: string }
  | { kind: "routine"; routineId: string; documentKey: "description" }
  | { kind: "record"; companyId: string; recordId: string; documentKey: "notes" };

function issueTarget(issueId: string, documentKey: string): DocumentAnnotationTarget {
  return { kind: "issue", issueId, documentKey };
}

function targetBasePath(target: DocumentAnnotationTarget) {
  if (target.kind === "routine") {
    return `/routines/${target.routineId}/description/annotations`;
  }
  if (target.kind === "record") {
    return `/companies/${target.companyId}/records/${target.recordId}/document/annotations`;
  }
  return `/issues/${target.issueId}/documents/${encodeURIComponent(target.documentKey)}/annotations`;
}

export const documentAnnotationsApi = {
  list: (
    issueId: string,
    key: string,
    options: DocumentAnnotationListOptions = {},
    requestOptions?: RequestOptions,
  ) => documentAnnotationsApi.listForTarget(issueTarget(issueId, key), options, requestOptions),
  listForTarget: (
    target: DocumentAnnotationTarget,
    options: DocumentAnnotationListOptions = {},
    requestOptions?: RequestOptions,
  ) => {
    const { status, includeComments, ...inlineRequestOptions } = options;
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (includeComments) params.set("includeComments", "true");
    const qs = params.toString();
    const url = `${targetBasePath(target)}${qs ? `?${qs}` : ""}`;
    const mergedOptions: RequestOptions | undefined =
      requestOptions || Object.keys(inlineRequestOptions).length > 0
        ? { ...inlineRequestOptions, ...requestOptions }
        : undefined;
    return mergedOptions
      ? api.get<DocumentAnnotationThreadWithComments[]>(url, mergedOptions)
      : api.get<DocumentAnnotationThreadWithComments[]>(url);
  },
  get: (issueId: string, key: string, threadId: string, options?: RequestOptions) =>
    documentAnnotationsApi.getForTarget(issueTarget(issueId, key), threadId, options),
  getForTarget: (target: DocumentAnnotationTarget, threadId: string, options?: RequestOptions) => {
    const url = `${targetBasePath(target)}/${threadId}`;
    return options
      ? api.get<DocumentAnnotationThreadWithComments>(url, options)
      : api.get<DocumentAnnotationThreadWithComments>(url);
  },
  create: (issueId: string, key: string, data: CreateDocumentAnnotationThreadRequest) =>
    documentAnnotationsApi.createForTarget(issueTarget(issueId, key), data),
  createForTarget: (target: DocumentAnnotationTarget, data: CreateDocumentAnnotationThreadRequest) =>
    api.post<DocumentAnnotationThreadWithComments>(
      targetBasePath(target),
      data,
    ),
  addComment: (
    issueId: string,
    key: string,
    threadId: string,
    data: CreateDocumentAnnotationCommentRequest,
  ) => documentAnnotationsApi.addCommentForTarget(issueTarget(issueId, key), threadId, data),
  addCommentForTarget: (
    target: DocumentAnnotationTarget,
    threadId: string,
    data: CreateDocumentAnnotationCommentRequest,
  ) =>
    api.post<DocumentAnnotationComment>(
      `${targetBasePath(target)}/${threadId}/comments`,
      data,
    ),
  setReactionForTarget: (
    target: DocumentAnnotationTarget,
    threadId: string,
    commentId: string,
    reaction: DocumentAnnotationCommentReactionName,
    present: boolean,
  ) => {
    const path = `${targetBasePath(target)}/${threadId}/comments/${commentId}/reactions/${reaction}`;
    return present
      ? api.put<DocumentAnnotationComment>(path, {})
      : api.delete<DocumentAnnotationComment>(path);
  },
  updateStatus: (
    issueId: string,
    key: string,
    threadId: string,
    status: DocumentAnnotationThreadStatus,
  ) => documentAnnotationsApi.updateStatusForTarget(issueTarget(issueId, key), threadId, status),
  updateStatusForTarget: (
    target: DocumentAnnotationTarget,
    threadId: string,
    status: DocumentAnnotationThreadStatus,
  ) => {
    return documentAnnotationsApi.updateThreadForTarget(target, threadId, { status });
  },
  updateThreadForTarget: (
    target: DocumentAnnotationTarget,
    threadId: string,
    payload: UpdateDocumentAnnotationThreadRequest,
  ) => api.patch<DocumentAnnotationThread>(`${targetBasePath(target)}/${threadId}`, payload),
};
