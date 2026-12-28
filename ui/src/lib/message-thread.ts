import type { CommentReaction } from "@paperclipai/shared";

export function toggleReaction(reactions: CommentReaction[], emoji: string, userId: string): CommentReaction[] {
  const current = reactions.find((entry) => entry.emoji === emoji);
  if (!current) return [...reactions, { emoji, actors: [{ type: "user", id: userId, createdAt: new Date().toISOString() }] }];
  const others = current.actors.filter((actor) => actor.id !== userId);
  const actors = others.length === current.actors.length
    ? [...current.actors, { type: "user" as const, id: userId, createdAt: new Date().toISOString() }] : others;
  return reactions.flatMap((entry) => entry !== current ? [entry] : actors.length ? [{ emoji, actors }] : []);
}

/** Comments are cached as pages, windows and single records. Untouched parts keep their identity. */
export function patchCommentReactions(data: unknown, commentId: string, reactions: CommentReaction[]): unknown {
  if (Array.isArray(data)) {
    let changed = false;
    const next = data.map((entry) => {
      const patched = patchCommentReactions(entry, commentId, reactions);
      changed ||= patched !== entry;
      return patched;
    });
    return changed ? next : data;
  }
  if (typeof data !== "object" || data === null) return data;
  if ("id" in data && data.id === commentId && "body" in data) return { ...data, reactions };
  for (const key of ["pages", "comments"] as const) {
    const nested = (data as Record<string, unknown>)[key];
    if (!Array.isArray(nested)) continue;
    const patched = patchCommentReactions(nested, commentId, reactions);
    if (patched !== nested) return { ...data, [key]: patched };
  }
  return data;
}

export function messageExcerpt(text: string) {
  return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
}
