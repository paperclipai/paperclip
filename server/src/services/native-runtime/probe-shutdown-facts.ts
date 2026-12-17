const DIAGNOSTICS = {
  "provider suffix did not prove durable drain before bounded runner suspension: ": "drain",
  "runner did not prove durable suspension before checkpoint: ": "suspend",
  "native_session_settlement_incomplete ": "settle",
} as const;
const FLAGS = ["runnerSuspended", "runnerRetained", "providerDrained", "runnerIdentityMatches", "semanticResultsSettled", "retainedEventsDrained", "runnerExited"];
const LABELS = ["commandStatus", "runnerLifecycle", "proofWindowEnd", "drainStatus"];

const NOTE_WORDS = new Set((
  "a after already an and another are as at be been before by cannot could did does for from has in into is it its may must no not of on or that the to too unexpected unexpectedly was were while with without "
  + "active acknowledged acknowledgement activation admission advanced ambiguous attachment authentication authority authenticated backpressure batch bootstrap broken budget buffer "
  + "capability checkpoint cleanup closed command confirmation confirmed conflict conflicting connection control controller count deadline delivered delivery digest disconnected drain durable duplicate "
  + "elapsed empty end error event events exceeded exhausted exited expired failed failure file finished fence frame fresh generation grace handshake host "
  + "identity inactive incomplete ingestion ingress input interrupted invalid item journal large lease lifecycle limit lost malformed memory message missing mismatch model new "
  + "notification opencode operation outbox output owned owner park pending permission pipe poll preparation preserved process protocol provider read receipt reconciliation reconnect recovery refused rejected remains renewal replay request required reset response restart restored result revoked root run running runner runtime "
  + "saved scheduled secure sequence server session shutdown signal size socket source space start started startup state status stopped storage store stream suffix suspended suspension "
  + "available commands compacted fingerprint non non-p0 only operator p0 pre prior reached reconciling reexecutable remain reserve semantic soft "
  + "answer answers arrived call calls codex completed contains different emitted exceed exceeds field history id identifier ids many method more named omitted one option outside parent question questions repeated requested resolve resumed reused set turns unauthorized unique valid "
  + "task terminal terminated thread timed timeout tool transition transport turn unacknowledged unavailable unknown unreadable unsupported upgrade usage version warm websocket write"
).split(" "));
/** A Runner note can quote a provider, so only words from the fixed list above leave it. Everything else becomes "*". */
const knownWords = (note: string) => note.split(/[^A-Za-z0-9_-]+/).flatMap(word => /^[A-Za-z]+(?:-[A-Za-z]+)+$/.test(word) ? word.split("-") : word).filter(Boolean).slice(0, 60)
  .map(word => NOTE_WORDS.has(word.toLowerCase()) ? word.toLowerCase() : "*").join(" ").replace(/\*(?: \*)+/g, "*");

/**
 * Reads why a test's Runner has not confirmed its shutdown. The Runner's
 * diagnostics also carry process output, so only known flags, short labels and
 * numbers leave this function, and the known words of the Runner's own notes.
 */
export function readProbeShutdownFacts(message: string): Record<string, unknown> | null {
  const prefix = (Object.keys(DIAGNOSTICS) as (keyof typeof DIAGNOSTICS)[]).find(candidate => message.startsWith(candidate));
  if (!prefix) return null;
  let value: Record<string, any>;
  try { value = JSON.parse(message.slice(prefix.length)); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const source = { ...value.suspensionState, ...value };
  const facts: Record<string, unknown> = { step: DIAGNOSTICS[prefix] };
  for (const key of FLAGS) if (typeof source[key] === "boolean") facts[key] = source[key];
  for (const key of LABELS) if (typeof source[key] === "string" && /^[a-z_]{1,40}$/.test(source[key])) facts[key] = source[key];
  if (typeof source.failureCode === "string" && /^[a-z]+(?:_[a-z0-9]+)+$/.test(source.failureCode) && source.failureCode.length <= 80) facts.failureCode = source.failureCode;
  if (typeof source.runnerSignal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(source.runnerSignal)) facts.runnerSignal = source.runnerSignal;
  if (Number.isSafeInteger(source.connections)) facts.connections = source.connections;
  if (Number.isSafeInteger(source.runnerExitCode)) facts.runnerExitCode = source.runnerExitCode;
  if (Array.isArray(source.runnerNotes)) {
    const notes = (source.runnerNotes as unknown[]).filter((note): note is string => typeof note === "string").slice(-4).map(knownWords);
    if (notes.length) facts.runnerNotes = notes;
  }
  facts.timings = Object.fromEntries(Object.entries(source.timings ?? {})
    .filter(([key, ms]) => /^[A-Za-z]{1,40}$/.test(key) && Number.isFinite(ms)).slice(0, 40));
  return facts;
}
