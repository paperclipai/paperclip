export type FreshContinuationCreatedObjects = { subtasks: string[]; comments: string[]; documents: string[]; readFollowUps?: string[];
  editedFollowUps?: string[] };

export const quoted = (value: string, max = 80) => `"${value.replace(/\s+/g, " ").trim().slice(0, max)}${value.length > max ? "..." : ""}"`;

/** The opening context of the continuation. It names no person who must act. */
export function freshContinuationNote(input: { runId: string; unverified: string[]; workspace: "restored_last_save" | "kept";
  created?: FreshContinuationCreatedObjects; inventoryUnknown?: boolean }) {
  const unknownWarning = input.inventoryUnknown
    ? " The provider's action inventory for that run is unavailable, so other actions with unknown outcomes may not be listed."
    : "";
  const actions = input.unverified.length
    ? `These actions of that run have unverified outcomes: ${input.unverified.join(", ")}. For each one, first check whether it took effect.${unknownWarning}`
    : input.inventoryUnknown
      ? "The provider's action inventory for that run is unavailable, so actions with unknown outcomes cannot be listed; check the task's recent history before repeating any side effect."
      : "No action of that run is recorded with an unknown outcome; check the task's recent history before repeating any side effect.";
  const files = input.workspace === "restored_last_save"
    ? "Its unsaved file changes could not be verified, so this run starts from the last saved version of the workspace; those changes were not applied."
    : "This run starts from the task's saved workspace.";
  const guidance = "Completed actions with recorded results are still not repeated; this applies only to the actions above, whose outcome is unknown. "
    + "If an action did not take effect, or repeating it is safe, do it again and continue the task. "
    + "If repeating it would be a governed or irreversible action, request it through the normal approval step. "
    + "Nothing about the previous attempt needs to be restored before you continue.";
  const created = input.created;
  const read = created?.readFollowUps?.length
    ? ` That run had already read these messages from a person: ${created.readFollowUps.join(", ")}. Answer each once; what it did after reading is below.`
    : "";
  const edited = created?.editedFollowUps?.length
    ? ` A person edited these messages after that run read them, so it never saw their current text; treat them as new: ${created.editedFollowUps.join(", ")}.`
    : "";
  const existing = created &&(created.subtasks.length || created.comments.length || created.documents.length)
    ? ` That run already did these, and they exist now: ${[
      created.subtasks.length ? `created subtasks ${created.subtasks.join(", ")}` : null,
      created.comments.length ? `posted comments ${created.comments.join(", ")}` : null,
      created.documents.length ? `saved documents ${created.documents.join(", ")}` : null,
    ].filter(Boolean).join("; ")}. Do not create or post them again; read them and continue from where they leave off.`
    : "";
  return `The previous attempt (run ${input.runId}) was cut off before it finished. ${files}${read}${edited}${existing} ${actions} ${guidance}`;
}
