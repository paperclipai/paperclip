export interface TaskConversationTarget {
  issueId: string;
  companyPrefix?: string;
  interactionId?: string;
  commentId?: string;
}

export function taskConversationTargetFromUrl(url: URL, origin: string): TaskConversationTarget | null {
  if (url.origin !== origin || url.search) return null;
  const match = url.pathname.match(/^\/(?:(?<prefix>[\w-]+)\/)?issues\/(?<issue>[\w-]+)\/?$/);
  if (!match) return null;
  const { prefix, issue } = match.groups!;
  const target = { issueId: issue!, ...(prefix ? { companyPrefix: prefix } : {}) };
  if (!url.hash) return target;
  const comment = url.hash.match(/^#comment-([\w-]+)$/);
  if (comment) return { ...target, commentId: comment[1] };
  const interaction = url.hash.match(/^#interaction-([\w-]+)$/);
  return interaction ? { ...target, interactionId: interaction[1] } : null;
}

interface CommentDeletion {
  deletedAt?: Date | string | null;
}

export function linkedCommentVisibility<E>(
  loaded: CommentDeletion | undefined,
  read: { data?: CommentDeletion; error: E | null; isFetching: boolean },
): { error: E | null; deleted: boolean; hidden: boolean } {
  if (loaded) return { error: null, deleted: Boolean(loaded.deletedAt), hidden: Boolean(loaded.deletedAt) };
  const error = read.error;
  const deleted = !error && Boolean(read.data?.deletedAt);
  const hidden = Boolean(error || deleted || (read.isFetching && !read.data));
  return { error, deleted, hidden };
}
