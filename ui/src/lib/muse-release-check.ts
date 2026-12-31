const manifestDigest = "55105b19a687eea52190a6bcb34feb32c1f859afb3f04ef667d873c37b7e1202";
const failure = "Could not verify the Muse v11 files. Check that this board serves the complete release and try again.";

async function verifyFile(name: string, digest: string, signal: AbortSignal) {
  const url = location.origin + "/api/muse/v1/assets/11/" + name;
  const response = await fetch(url, {
    mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal,
  });
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url) || !response.body) {
    throw new Error(failure);
  }
  const bytes = new Uint8Array(name === "manifest.json" ? 4096 : 128 * 1024);
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) {
        await reader.cancel();
        throw new Error(failure);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const content = bytes.subarray(0, size);
  const hash = await crypto.subtle.digest("SHA-256", content);
  const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== digest) throw new Error(failure);
  return content;
}

export async function verifyMuseRelease(origin: string): Promise<void> {
  if (location.protocol !== "https:" || origin !== location.origin) {
    throw new Error("Open this board at its public HTTPS address to verify the Muse v11 files.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const manifest = await verifyFile("manifest.json", manifestDigest, controller.signal);
    const { assets } = JSON.parse(new TextDecoder().decode(manifest));
    await Promise.all(["client.py", "detector.sh", "instructions.md"].map(name =>
      verifyFile(name, assets[name].sha256, controller.signal),
    ));
    controller.signal.throwIfAborted();
  } catch {
    controller.abort();
    throw new Error(failure);
  } finally {
    clearTimeout(timer);
  }
}
