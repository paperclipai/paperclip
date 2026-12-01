import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";

export type UrlProbeResult = { url: string; status: number | null; bodyMatched: boolean | null; error: string | null };

const MAX_BODY_BYTES = 256 * 1024;

/** True for addresses a receipt probe must never reach: loopback, private, link-local, CGNAT, ULA, multicast. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("::ffff:")) return isBlockedAddress(lower.slice(7));
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (/^fe[89ab]/.test(lower)) return true;
    if (lower.startsWith("ff")) return true;
    return false;
  }
  return true;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A DNS lookup that refuses blocked addresses. The HTTPS request uses it for
 * the connection itself, so a host cannot pass the check and then resolve to
 * a private address when the socket opens.
 */
function guardedLookup(hostname: string, options: object, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const list = addresses as LookupAddress[];
    const allowed = list.filter((entry) => !isBlockedAddress(entry.address));
    if (allowed.length === 0 || allowed.length !== list.length) {
      const blocked = new Error(`Refusing to probe ${hostname}: it resolves to a private or reserved address`);
      return callback(Object.assign(blocked, { code: "EADDRBLOCKED" }), []);
    }
    const wantsAll = (options as { all?: boolean }).all === true;
    if (wantsAll) return callback(null, allowed);
    return callback(null, allowed[0].address, allowed[0].family);
  });
}

/**
 * Fetches an https URL once, without following redirects, and reports the
 * status and whether the first 256 KB of the body contain `bodyIncludes`.
 */
export function probeUrl(url: string, options: { bodyIncludes?: string; timeoutMs?: number } = {}): Promise<UrlProbeResult> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      resolve({ url, status: null, bodyMatched: null, error: "invalid_url" });
      return;
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      resolve({ url, status: null, bodyMatched: null, error: "url_not_allowed" });
      return;
    }
    if (isIP(parsed.hostname.replace(/^\[|\]$/g, "")) && isBlockedAddress(parsed.hostname.replace(/^\[|\]$/g, ""))) {
      resolve({ url, status: null, bodyMatched: null, error: "url_not_allowed" });
      return;
    }
    const req = request(
      parsed,
      {
        method: "GET",
        lookup: guardedLookup as never,
        timeout: options.timeoutMs ?? 10_000,
        headers: { "user-agent": "paperclip-receipt-check/1", accept: "text/html,application/json,*/*" },
      },
      (res) => {
        const status = res.statusCode ?? null;
        if (!options.bodyIncludes) {
          res.resume();
          resolve({ url, status, bodyMatched: null, error: null });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (size >= MAX_BODY_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_BODY_BYTES) res.destroy();
        });
        const finish = () => {
          const body = Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8");
          resolve({ url, status, bodyMatched: body.includes(options.bodyIncludes!), error: null });
        };
        res.on("end", finish);
        res.on("close", finish);
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ url, status: null, bodyMatched: null, error: error.code ?? "request_failed" });
    });
    req.end();
  });
}
