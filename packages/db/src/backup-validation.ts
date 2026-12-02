import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";

/** Structural validation, not a restore drill. Read the full archive, including
 * the gzip trailer, with bounded memory. Never include SQL in error messages. */
export async function validateDatabaseBackup(backupFile: string): Promise<void> {
  const file = await open(backupFile, "r");
  const magic = Buffer.alloc(2);
  try { await file.read(magic, 0, 2, 0); } finally { await file.close(); }
  const decoder = new StringDecoder("utf8");
  let head = "";
  let tail = "";
  let schema = false;
  let bytes = 0;
  const inspect = (text: string) => {
    if (head.length < 4096) head = (head + text).slice(0, 4096);
    const window = tail + text;
    schema ||= /(?:^|\n)CREATE (?:UNLOGGED )?TABLE\s/.test(window);
    tail = window.slice(-4096);
  };
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      inspect(decoder.write(chunk));
      callback();
    },
    final(callback) { inspect(decoder.end()); callback(); },
  });
  const input = createReadStream(backupFile);
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    await pipeline(input, createGunzip(), sink);
  } else {
    await pipeline(input, sink);
  }
  if (bytes === 0) throw new Error("Database backup contains no SQL.");
  const native = /^--\r?\n-- PostgreSQL database dump\r?\n/.test(head);
  const javascript = /^-- Paperclip database backup\r?\n/.test(head);
  const complete = native
    ? /\n-- PostgreSQL database dump complete\r?\n--(?:\r?\n|$)/.test(tail)
    : javascript && /\nCOMMIT;\s*(?:-- paperclip statement breakpoint [^\n]+)?\s*$/.test(tail);
  if (!schema || !complete) {
    throw new Error("Database backup lacks table schema or a recognized completion marker.");
  }
}
