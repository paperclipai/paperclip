import type { LiveDocumentBinding } from "@/components/document-editor/live/live-document-session";
import { TestClient, TestSocket, type TestServer } from "@/components/document-editor/live/live-test-harness";

const TYPING_MS = 140;
const SENTENCE = " Sam asks around and writes the names down here.";

export function storyLiveBinding(server: TestServer, user: string): LiveDocumentBinding {
  let base = { body: server.latest.body, revisionId: server.latest.id };
  return {
    companyId: "company",
    documentId: "document",
    openSocket: () => new TestSocket(server, user) as unknown as WebSocket,
    attach: (session) => session && {
      getBase: () => base,
      onState: () => undefined,
      onIncluded: ({ body, id }) => {
        base = { body, revisionId: id };
      },
      onChanged: () => undefined,
      onConflict: () => undefined,
    },
  };
}

export function startStoryWriters(server: TestServer): () => void {
  const sam = new TestClient(server, "Sam Park");
  const dana = new TestClient(server, "Dana Lee");
  const reader = new TestClient(server, "Kim Roy", { mode: "viewing" });
  let written = 0;
  const timer = setInterval(() => {
    if (!sam.session.isLive || !dana.session.isLive) return;
    if (written === 0) {
      dana.focus();
      dana.editor.commands.setTextSelection({ from: 19, to: 38 });
      sam.focus();
    }
    if (written === SENTENCE.length) {
      clearInterval(timer);
      return;
    }
    sam.typeAt(SENTENCE[written]!, `projector?${SENTENCE.slice(0, written)}`);
    sam.editor.commands.setTextSelection(sam.editor.state.doc.content.size - 1);
    written += 1;
  }, TYPING_MS);
  return () => {
    clearInterval(timer);
    for (const client of [sam, dana, reader]) client.leave();
  };
}
