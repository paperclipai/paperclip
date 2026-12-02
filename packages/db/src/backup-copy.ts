const DEFAULT_BACKUP_WRITE_BUFFER_BYTES = 1024 * 1024;

/** Keep COPY's backpressure bounded without one filesystem syscall per row.
 * PostgreSQL sends CopyData per tuple; awaiting a disk write for each small tuple
 * keeps its single snapshot/statement open while the client drains the table.
 * Buffer only one MiB, await each flush, and preserve native COPY bytes exactly.
 */
export async function writeDatabaseCopyStream(
  stream: AsyncIterable<Buffer | string>,
  write: (chunk: Buffer) => Promise<void>,
): Promise<void> {
  let chunks: Buffer[] = [];
  let bytes = 0;
  const flush = async () => {
    if (bytes === 0) return;
    await write(Buffer.concat(chunks, bytes));
    chunks = [];
    bytes = 0;
  };
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (bytes + chunk.length > DEFAULT_BACKUP_WRITE_BUFFER_BYTES) await flush();
    if (chunk.length >= DEFAULT_BACKUP_WRITE_BUFFER_BYTES) {
      await write(chunk);
    } else {
      chunks.push(chunk);
      bytes += chunk.length;
    }
  }
  await flush();
}
