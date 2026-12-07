import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";

type RateCard = {
  version: string;
  validFrom: string;
  validUntil: string;
  inputUsdPerMillion: string;
  cachedInputUsdPerMillion: string;
  outputUsdPerMillion: string;
  evidence: string;
};
type Settings = { model: string; location: string; rateCards: RateCard[] };
const object = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const counter = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const decimal = (v: unknown): v is string => typeof v === "string" && /^\d+(?:\.\d{1,9})?$/.test(v) && v.length <= 30;
const units = (v: string) => {
  const [whole, fraction = ""] = v.split(".");
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
};
const dollars = (v: bigint) => `${v / 1_000_000_000n}.${String(v % 1_000_000_000n).padStart(9, "0")}`;
const describe = (r: RateCard) => `${r.version} [${r.validFrom},${r.validUntil}) USD/M=${r.inputUsdPerMillion}/${r.cachedInputUsdPerMillion}/${r.outputUsdPerMillion}; ${r.evidence}`;

/** Explicit operator rates, not the gateway catalog's zero/default cost. */
export function readVertexBilling(value: unknown, now = Date.now()): Settings | null {
  if (value === undefined) return null;
  const s = object(value);
  if (!s || typeof s.model !== "string" || !/^gemini-[a-z0-9.-]+$/.test(s.model)
    || typeof s.location !== "string" || !/^(?:eu|[a-z]+-[a-z]+\d+)$/.test(s.location)
    || !Array.isArray(s.rateCards) || !s.rateCards.length || s.rateCards.length > 12) {
    throw new Error("vertexBilling requires model, non-global location and versioned rateCards");
  }
  const cards = s.rateCards.map(raw => {
    const r = object(raw);
    if (!r || typeof r.version !== "string" || !r.version || r.version.length > 120
      || typeof r.evidence !== "string" || !r.evidence || r.evidence.length > 1000
      || typeof r.validFrom !== "string" || typeof r.validUntil !== "string"
      || !r.validFrom.endsWith("Z") || !r.validUntil.endsWith("Z")
      || !Number.isFinite(Date.parse(r.validFrom)) || !Number.isFinite(Date.parse(r.validUntil))
      || Date.parse(r.validFrom) >= Date.parse(r.validUntil)
      || !decimal(r.inputUsdPerMillion) || !decimal(r.cachedInputUsdPerMillion) || !decimal(r.outputUsdPerMillion)
      || [r.inputUsdPerMillion, r.cachedInputUsdPerMillion, r.outputUsdPerMillion].some(v => units(v as string) === 0n)) {
      throw new Error("Invalid Vertex rate card; prices must be positive USD per million tokens");
    }
    return r as RateCard;
  }).sort((a, b) => Date.parse(a.validFrom) - Date.parse(b.validFrom));
  if (cards.some((r, i) => i > 0 && Date.parse(r.validFrom) < Date.parse(cards[i - 1].validUntil))) {
    throw new Error("Vertex rate card windows must not overlap");
  }
  if (new Set(cards.map(r => r.version)).size !== cards.length) throw new Error("Vertex rate card versions must be unique");
  if (cards.reduce((size, r) => size + describe(r).length + 150, 0) > 900) {
    throw new Error("Vertex rate card evidence exceeds the receipt provenance limit");
  }
  if (!cards.some(r => Date.parse(r.validFrom) <= now && now < Date.parse(r.validUntil))) {
    throw new Error("No current Vertex rate card; update prices before starting provider work");
  }
  return { model: s.model, location: s.location, rateCards: cards };
}

/** One unique run session, one cumulative checkpoint source. Retain accounting
 * fields only, never the received message, response text or credentials. */
export function createVertexAccounting(input: {
  settings: Settings;
  sessionKey: string;
  runId: string;
  trackedRunIds: Set<string>;
  onUsage: (receipt: AdapterUsageCheckpoint) => Promise<void>;
  onFailure: () => void;
}) {
  const messages = new Map<string, { input: number; cached: number; output: number; cost: bigint; version: string }>();
  let observedOutput = 0, unavailable = false, failure: unknown, failed = false, closed = false;
  let chain = Promise.resolve();
  function snapshot(complete: boolean): AdapterUsageCheckpoint {
    const rows = [...messages.values()];
    const total = (key: "input" | "cached" | "output") => rows.reduce((n, r) => n + r[key], 0);
    const accountedOutput = total("output");
    const usage = { inputTokens: total("input"), cachedInputTokens: total("cached"), outputTokens: Math.max(accountedOutput, observedOutput), cacheWriteTokens: 0 };
    if (!Object.values(usage).every(counter)) throw new Error("Vertex run usage exceeds safe counters");
    const valid = !unavailable && !failed && observedOutput <= accountedOutput;
    const selected = input.settings.rateCards.filter(r => rows.some(row => row.version === r.version));
    const evidence = selected.map(r => {
      const entries = rows.filter(row => row.version === r.version);
      const totals = (field: "input" | "cached" | "output") => entries.reduce((n, row) => n + row[field], 0);
      return `${describe(r)}; tokens=${totals("input")}/${totals("cached")}/${totals("output")}; USD=${dollars(entries.reduce((n, row) => n + row.cost, 0n))}`;
    }).join("; ");
    return {
      attemptId: input.runId, provider: "google-vertex", biller: "google-vertex",
      billingType: "api", model: input.settings.model, usageBasis: "per_run", usage,
      ...(rows.length ? { costUsdExact: dollars(rows.reduce((n, r) => n + r.cost, 0n)) } : {}),
      costStatus: rows.length ? "estimated" : "unpriced",
      pricingProvenance: { source: "operator", version: "vertex-operator-rates/v1",
        evidence: `OpenClaw message usage; Vertex ${input.settings.location}; `
          + evidence },
      complete: complete && valid && rows.length > 0,
    };
  }
  function accept(frame: { event: string; payload?: unknown }) {
    const p = object(frame.payload);
    if (!p || p.sessionKey !== input.sessionKey) return false;
    if (frame.event === "agent" && p.stream === "usage" && typeof p.runId === "string" && input.trackedRunIds.has(p.runId)) {
      const data = object(p.data);
      if (object(data?.usageReport)?.state === "unavailable") {
        unavailable = true;
        throw new Error("Gateway reports unavailable run usage");
      }
      if (counter(data?.outputTokens)) observedOutput = Math.max(observedOutput, data.outputTokens);
      return false;
    }
    if (frame.event !== "session.message") return false;
    const m = object(p.message), meta = object(m?.__openclaw);
    if (!m || m.role !== "assistant") return false;
    if (typeof meta?.runId !== "string" || !input.trackedRunIds.has(meta.runId)) return false;
    const id = typeof p.messageId === "string" ? p.messageId : null;
    const u = object(m.usage);
    if (!id || m.provider !== "google-vertex" || m.model !== input.settings.model
      || !u || object(u.usageReport)?.state === "unavailable"
      || !counter(u.input) || !counter(u.output) || !counter(u.cacheRead) || u.cacheWrite !== 0
      || !counter(m.timestamp)) {
      unavailable = true;
      throw new Error("Missing or unsupported Vertex message usage; provider work must stop");
    }
    const timestamp = m.timestamp as number;
    const r = input.settings.rateCards.find(r => Date.parse(r.validFrom) <= timestamp
      && timestamp < Date.parse(r.validUntil));
    if (!r) throw new Error("Vertex message falls outside reviewed rate card windows");
    const previous = messages.get(id);
    if (previous && (u.input !== previous.input || u.output !== previous.output || u.cacheRead !== previous.cached)) {
      throw new Error("A committed Vertex message changed its usage");
    }
    if (previous) return false;
    // OpenClaw input excludes cache reads; output already includes thoughts.
    const numerator = BigInt(u.input) * units(r.inputUsdPerMillion)
      + BigInt(u.cacheRead) * units(r.cachedInputUsdPerMillion) + BigInt(u.output) * units(r.outputUsdPerMillion);
    messages.set(id, { input: u.input, cached: u.cacheRead, output: u.output,
      cost: (numerator + 500_000n) / 1_000_000n, version: r.version });
    return true;
  }
  return {
    event(frame: { event: string; payload?: unknown }) {
      if (closed) return;
      // Copy no content into the asynchronous queue. Parse numeric fields now.
      try { if (!accept(frame)) return; } catch (error) { failed = true; failure = error; input.onFailure(); }
      const receipt = snapshot(false);
      if (!messages.size && !unavailable && !failed) return;
      chain = chain.then(() => input.onUsage(receipt)).catch(error => {
        failed = true; failure = error; input.onFailure();
      });
    },
    async finish(terminal: boolean) {
      closed = true;
      await chain;
      const receipt = snapshot(terminal);
      await input.onUsage(receipt);
      if (failed) throw failure;
      return receipt;
    },
    async partial() { await chain; return snapshot(false); },
  };
}
