// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IssueAttachment } from "@paperclipai/shared";
import { loadDraft, loadDraftAttachments, saveDraft } from "./composer-draft";
import { acceptRestoredDrafts, messageToDraft, restoreToComposer } from "./composer-restore";

const file = (id: string, name: string) => ({
  id, originalFilename: name, byteSize: 12, contentType: "text/plain", contentPath: `/api/attachments/${id}/content`,
}) as IssueAttachment;

afterEach(() => localStorage.clear());

describe("messageToDraft", () => {
  it("turns the trailing file links back into chips and leaves inline files in the text", () => {
    const draft = messageToDraft({
      body: "See ![plan](/api/attachments/a/content) first.\n\n[notes.txt](/api/attachments/b/content)\n\n![shot \\[1\\].png](/api/attachments/c/content)",
      attachments: [file("a", "plan"), file("b", "notes.txt"), file("c", "shot [1].png")],
    });
    expect(draft.text).toBe("See ![plan](/api/attachments/a/content) first.");
    expect(draft.attachments.map(({ attachmentId, inline }) => [attachmentId, inline])).toEqual([["a", true], ["b", false], ["c", false]]);
  });

  it("keeps a trailing link the person wrote to a file that is not on the message", () => {
    const body = "Compare with\n[old.txt](/api/attachments/other/content)";
    expect(messageToDraft({ body, attachments: [] }).text).toBe(body);
  });

  it("restores a files-only message and a native command", () => {
    expect(messageToDraft({ body: "[b](/api/attachments/b/content)", attachments: [file("b", "b")] }).text).toBe("");
    expect(messageToDraft({ body: "Do it", attachments: [], nativeCommand: "swarm" }).text).toBe("/swarm Do it");
  });
});

describe("restoreToComposer", () => {
  const fileId = "00000000-0000-4000-8000-000000000001";
  const draft = { text: "Undone", attachments: messageToDraft({ body: "", attachments: [file(fileId, "b.txt")] }).attachments };

  it("hands the draft to the composer on screen", () => {
    const accept = vi.fn();
    const release = acceptRestoredDrafts("key", accept);
    restoreToComposer("key", draft);
    expect(accept).toHaveBeenCalledWith(draft);
    expect(loadDraft("key")).toBe("");
    release();
  });

  it("puts it in front of the saved draft when no composer is on screen", () => {
    saveDraft("key", "Typed since");
    restoreToComposer("key", draft);
    expect(loadDraft("key")).toBe("Undone\n\nTyped since");
    expect(loadDraftAttachments("key")).toMatchObject([{ attachmentId: fileId, name: "b.txt" }]);
  });
});
