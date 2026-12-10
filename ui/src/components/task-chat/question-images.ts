import { issuesApi } from "@/api/issues";
import { errorStatus } from "@/api/errors";
import { readStagedIssueFiles, writeStagedIssueFiles } from "@/lib/staged-issue-files";
import { createUuid } from "@/lib/uuid";

const localImage = /paperclip-question-image:([0-9a-f-]{36})/g;
type Upload = (file: File) => Promise<string>;

export function questionImages(requestId: string) {
  const key = `paperclip:question-images:${requestId}`;
  const uploaded = new Map<string, string>();
  const possiblySubmitted = new Set<string>();
  async function stage(file: File) {
    const id = createUuid();
    const copy = new File([await file.arrayBuffer()], file.name, { type: file.type });
    await writeStagedIssueFiles(key, [{ id, file: copy, kind: "attachment" }], []);
    return `paperclip-question-image:${id}`;
  }
  async function read(id: string) {
    const staged = (await readStagedIssueFiles(key)).find(entry => entry.id === id);
    if (!staged) throw new Error("This screenshot is unavailable. Remove it and attach it again.");
    return staged.file;
  }
  async function preview(src: string) {
    const match = src.match(/^paperclip-question-image:([0-9a-f-]{36})$/);
    if (!match) return src;
    const file = await read(match[1]!);
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }
  async function prepare(text: string, upload?: Upload) {
    for (const [token, id] of text.matchAll(localImage)) {
      let url = uploaded.get(id!);
      if (!url) {
        if (!upload) throw new Error("Image uploads are unavailable.");
        url = await upload(await read(id!));
        uploaded.set(id!, url);
      }
      text = text.replaceAll(token!, () => url!);
    }
    return text;
  }
  async function send<T>(prepareAnswers: () => Promise<T>, submit: (answers: T) => Promise<void> | void) {
    let sending = false;
    try {
      const answers = await prepareAnswers();
      sending = true;
      await submit(answers);
    } catch (error) {
      const status = errorStatus(error instanceof Error && error.cause ? error.cause : error);
      if (sending && !(status && status >= 400 && status < 500 && status !== 408)) {
        for (const id of uploaded.keys()) possiblySubmitted.add(id);
      }
      for (const [id, url] of uploaded) {
        if (possiblySubmitted.has(id)) continue;
        const attachment = /^\/api\/attachments\/([0-9a-f-]{36})\/content$/.exec(url);
        if (!attachment) continue;
        await issuesApi.deleteAttachment(attachment[1]!);
        uploaded.delete(id);
      }
      throw error;
    }
  }
  async function discardRemoved(before: string, after: string) {
    const removed = Array.from(before.matchAll(localImage)).filter(([token]) => !after.includes(token)).map(match => match[1]!);
    if (removed.length) await writeStagedIssueFiles(key, [], removed);
  }
  return { stage, preview, prepare, send, discardRemoved };
}
