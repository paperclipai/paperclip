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
