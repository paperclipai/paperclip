// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { LiveDocumentOwner, LiveDocumentSession } from "@/components/document-editor/live/live-document-session";
import { useEditableDocument, type DocumentStore, type EditableDocument } from "./useEditableDocument";

const saved: EditableDocument = {
  id: "document", companyId: "company", title: null, body: "Old text", latestRevisionId: "revision-1", latestRevisionNumber: 1,
};

function createStore(draftKey: string | null): DocumentStore<EditableDocument> {
  return {
    draftKey, load: vi.fn(async () => saved), save: vi.fn(async ({ body }) => ({ ...saved, body, latestRevisionId: "revision-2", latestRevisionNumber: 2 })), cache: vi.fn(), refresh: vi.fn(), onSaved: vi.fn(),
    onSuggestionsAccepted: vi.fn(), onSuggestionsRefused: vi.fn(),
  };
}

describe("an editable document", () => {
  let root: Root;
  let editor: ReturnType<typeof useEditableDocument<EditableDocument>>;

  function Editor({ store, isReader = false, currentDoc = saved }: { store: DocumentStore<EditableDocument>; isReader?: boolean; currentDoc?: EditableDocument }) {
    editor = useEditableDocument({ store, currentDoc, isReadOnly: isReader, readersSuggest: isReader });
    return null;
  }
  const show = (store: DocumentStore<EditableDocument>) => act(async () => root.render(<Editor store={store} />));

  function goLive() {
    const shared: string[] = [];
    const session = {
      isLive: true,
      includedRevision: { id: "revision-1", number: 1, body: "Old text" },
      getSnapshot: () => ({ status: "live", isSaver: true }),
      settle: async () => undefined,
      resume: vi.fn(async () => undefined),
      waitForIncluded: async () => undefined,
      changeText: (text: string) => {
        shared.push(text);
        editor.updateDraftBody(text);
      },
      confirmed: () => ({ body: shared.at(-1) ?? "Old text", stamp: { epoch: "epoch", version: shared.length } }),
      typed: () => ({ body: shared.at(-1) ?? editor.draftBody, includesLive: { epoch: "epoch", version: shared.length, windowId: "window" } }),
      mergeRevision: vi.fn(() => true),
      closeAfter: vi.fn(),
    };
    let owner: LiveDocumentOwner | null = null;
    act(() => {
      owner = editor.live!.attach(session as unknown as LiveDocumentSession);
      owner!.onState({ status: "live", isSaver: true } as Parameters<LiveDocumentOwner["onState"]>[0]);
    });
    return { session, shared, owner: owner! as LiveDocumentOwner };
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    window.localStorage.clear();
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps unsaved text for the account that typed it", async () => {
    const ann = createStore("draft:ann");
    vi.mocked(ann.save).mockRejectedValue(new TypeError("Failed to fetch"));
    await show(ann);
    act(() => editor.updateDraftBody("Ann's private draft"));
    await act(async () => root.unmount());

    root = createRoot(document.createElement("div"));
    const ben = createStore("draft:ben");
    await show(ben);
    expect(editor.draftBody).toBe("Old text");
    await act(async () => root.unmount());

    root = createRoot(document.createElement("div"));
    await show(createStore(null));
    expect(editor.draftBody).toBe("Old text");
    await show(ann);
    expect(editor.draftBody).toBe("Ann's private draft");
    expect(ben.save).not.toHaveBeenCalled();
  });

  it("takes a suggestion out of the shared text again when it was already decided", async () => {
    const store = createStore("draft:ann");
    vi.mocked(store.save).mockImplementationOnce(async () => {
      editor.updateDraftBody("New text\n\nTyped meanwhile");
      throw new ApiError("This suggestion was already decided", 409, null);
    });
    await show(store);
    const { shared } = goLive();
    await act(async () => void await editor.acceptSuggestions([{ id: "suggestion", original: "Old", replacement: "New", start: 0 }], "New text"));
    expect(shared).toEqual(["New text", "Old text\n\nTyped meanwhile"]);
    expect(store.onSuggestionsRefused).toHaveBeenCalled();
  });

  it("does not accept a suggestion before its text is confirmed", async () => {
    const store = createStore("draft:ann");
    await show(store);
    const { session, shared } = goLive();
    Object.assign(session, { hasPendingSteps: true });
    const accepted = [{ id: "suggestion", original: "Old", replacement: "New", start: 0 }];
    await act(async () => void expect(await editor.acceptSuggestions(accepted, "New text")).toBe(false));
    expect(store.save).not.toHaveBeenCalled();
    expect(shared).toEqual(["New text", "Old text"]);
    expect(editor.isWaitingForConnection).toBe(true);
    Object.assign(session, { hasPendingSteps: false });
    await act(async () => void await editor.acceptSuggestions(accepted, "New text"));
    expect(store.save).toHaveBeenCalledWith(expect.objectContaining({ body: "New text", acceptedSuggestions: accepted }));
  });

  it("keeps a title that could not be saved and sends it again", async () => {
    const store = createStore("draft:ann");
    vi.mocked(store.save).mockRejectedValueOnce(new ApiError("Too long", 400, null)).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await show(store);
    await act(async () => void expect(await editor.renameDocument("New title", { keepsTitle: true })).toBe(false));
    expect(editor.unsavedTitle).toBe("New title");
    await act(async () => void expect(await editor.flush()).toBe(false));
    await act(async () => void await vi.advanceTimersByTimeAsync(2_000));
    expect(store.save).toHaveBeenCalledTimes(3);
    expect(store.save).toHaveBeenLastCalledWith(expect.objectContaining({ title: "New title" }));
    expect(editor.unsavedTitle).toBeNull();
  });

  it("lets a reader suggest while someone else has unsaved text", async () => {
    const store = createStore("draft:ann");
    await act(async () => root.render(<Editor store={store} isReader />));
    const { session } = goLive();
    act(() => session.changeText("Text that someone else types"));
    await act(async () => void expect(await editor.changeMode("suggesting")).toBe(true));
    expect(editor.mode).toBe("suggesting");
    expect(store.save).not.toHaveBeenCalled();
  });

  it("reads another revision again after a failed read, also without unsaved text", async () => {
    const store = createStore("draft:ann");
    const next = { ...saved, body: "Agent text", latestRevisionId: "revision-2", latestRevisionNumber: 2 };
    vi.mocked(store.load).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(next);
    await show(store);
    const { session, owner } = goLive();
    await act(async () => owner.onChanged(2));
    expect(session.mergeRevision).not.toHaveBeenCalled();
    await act(async () => void await vi.advanceTimersByTimeAsync(2_000));
    expect(session.mergeRevision).toHaveBeenCalledWith({ id: "revision-2", number: 2, body: "Agent text" });
  });

  it("says that it waits while the connection is gone", async () => {
    await show(createStore("draft:ann"));
    const { owner } = goLive();
    act(() => editor.updateDraftBody("New text"));
    expect(editor.isWaitingForConnection).toBe(false);
    act(() => owner.onState({ status: "reconnecting", isSaver: false } as Parameters<LiveDocumentOwner["onState"]>[0]));
    expect(editor.isWaitingForConnection).toBe(true);
  });

  it("keeps to the shared text while it reconnects, also when another revision arrives", async () => {
    const store = createStore("draft:ann");
    await show(store);
    const { session, owner } = goLive();
    act(() => editor.updateDraftBody("Old text, shared"));
    Object.assign(session, { isLive: false, getSnapshot: () => ({ status: "reconnecting", isSaver: false }) });
    act(() => owner.onState({ status: "reconnecting", isSaver: false } as Parameters<LiveDocumentOwner["onState"]>[0]));
    const next = { ...saved, body: "Old text, shared", latestRevisionId: "revision-2", latestRevisionNumber: 2 };
    await act(async () => root.render(<Editor store={store} currentDoc={next} />));
    expect(editor.draftBody).toBe("Old text, shared");
    expect(owner.getBase()).toMatchObject({ body: "Old text", revisionId: "revision-1" });
    await act(async () => void expect(await editor.flush()).toBe(false));
    expect(session.resume).toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(editor.isWaitingForConnection).toBe(true);
    Object.assign(session, { isLive: true, getSnapshot: () => ({ status: "live", isSaver: false }), confirmed: () => ({ body: "Old text", stamp: { epoch: "epoch", version: 0 } }) });
    act(() => owner.onState({ status: "live", isSaver: false } as Parameters<LiveDocumentOwner["onState"]>[0]));
    await act(async () => void await vi.advanceTimersByTimeAsync(2_000));
    expect(editor.isWaitingForConnection).toBe(false);
  });

  it("has nothing to wait for while it reconnects without unsaved text", async () => {
    const store = createStore("draft:ann");
    await show(store);
    const { session, owner } = goLive();
    Object.assign(session, { isLive: false, getSnapshot: () => ({ status: "reconnecting", isSaver: false }) });
    act(() => owner.onState({ status: "reconnecting", isSaver: false } as Parameters<LiveDocumentOwner["onState"]>[0]));
    await act(async () => void expect(await editor.changeMode("viewing")).toBe(true));
    expect(session.resume).not.toHaveBeenCalled();
    expect(editor.isWaitingForConnection).toBe(false);
    Object.assign(session, { hasPendingSteps: true });
    await act(async () => void expect(await editor.changeMode("suggesting")).toBe(false));
    expect(editor.isWaitingForConnection).toBe(true);
  });

  it("shows a reader no waiting save after a reconnect", async () => {
    const store = createStore("draft:ann");
    await show(store);
    const { session, owner } = goLive();
    await act(async () => root.render(<Editor store={store} isReader />));
    act(() => editor.updateDraftBody("Old text, shared"));
    const status = (next: "live" | "reconnecting") => {
      Object.assign(session, { isLive: next === "live", getSnapshot: () => ({ status: next, isSaver: false }) });
      act(() => owner.onState({ status: next, isSaver: false } as Parameters<LiveDocumentOwner["onState"]>[0]));
    };
    status("reconnecting");
    await act(async () => void expect(await editor.flush()).toBe(true));
    expect(editor.saveError).toBeNull();
    Object.assign(session, { hasPendingSteps: true });
    await act(async () => void expect(await editor.flush()).toBe(false));
    expect(editor.isWaitingForConnection).toBe(true);
    Object.assign(session, { hasPendingSteps: false });
    status("live");
    await act(async () => void await vi.advanceTimersByTimeAsync(2_000));
    expect(editor.isWaitingForConnection).toBe(false);
  });

  it("saves unsaved text when the page closes, also during another save", async () => {
    const store = createStore("draft:ann");
    await show(store);
    window.dispatchEvent(new Event("pagehide"));
    expect(store.save).not.toHaveBeenCalled();
    vi.mocked(store.save).mockReturnValue(new Promise(() => undefined));
    act(() => editor.updateDraftBody("New text"));
    await act(async () => void vi.advanceTimersByTime(5_000));
    expect(store.save).toHaveBeenCalledTimes(1);
    act(() => editor.updateDraftBody("New text and more"));
    window.dispatchEvent(new Event("pagehide"));
    expect(store.save).toHaveBeenLastCalledWith(expect.objectContaining({ body: "New text and more", isLeavingPage: true }));
  });

  it("stores the newest live text when the page closes", async () => {
    const store = createStore("draft:ann");
    await show(store);
    const { session } = goLive();
    act(() => editor.updateDraftBody("New tex"));
    Object.assign(session, { typed: () => ({ body: "New text", includesLive: { epoch: "epoch", version: 1, windowId: "window" } }) });
    window.dispatchEvent(new Event("pagehide"));
    expect(store.save).toHaveBeenLastCalledWith(expect.objectContaining({ body: "New text", includesLive: { epoch: "epoch", version: 1, windowId: "window" } }));
    expect(JSON.parse(window.localStorage.getItem("draft:ann")!)).toMatchObject({ body: "New text" });
  });
});
