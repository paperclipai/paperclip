/**
 * Canonical JSON bounds shared between the TypeScript PRP control plane and the
 * ACPX sidecar. Kept synchronized with Rust `MAX_SEMANTIC_INPUT_JSON_*` in
 * `runner/crates/runner-core/src/durable/state.rs`.
 *
 * Byte limits differ intentionally by transport layer:
 * - Native/durable `semantic_tool.input` allows up to 480 KiB (at most 245,760 JSON nodes).
 * - ACPX sidecar IPC enforces a tighter 256 KiB payload ceiling (`MAX_EVENT_PAYLOAD_BYTES`)
 *   before applying these shared canonical depth and node bounds.
 */
export const MAX_SEMANTIC_INPUT_JSON_DEPTH = 64;
export const MAX_SEMANTIC_INPUT_JSON_NODES = 250_000;

/**
 * Durable event envelopes wrap `semantic.input` inside `envelope -> payload ->
 * semantic_tool|mcp_app -> input` (4 wrapper levels). Adding explicit wrapper
 * headroom lets replay comparison canonicalize full-depth (64-level) inputs
 * without relaxing the depth-64 cap on inner inputs.
 */
export const SEMANTIC_INPUT_ENVELOPE_WRAPPER_DEPTH_HEADROOM = 16;
export const MAX_ENVELOPE_CANONICAL_JSON_DEPTH =
  MAX_SEMANTIC_INPUT_JSON_DEPTH + SEMANTIC_INPUT_ENVELOPE_WRAPPER_DEPTH_HEADROOM;

export function assertSemanticInputJsonBounds(value: unknown, subject: string): void {
  const stack: Array<{ depth: number; value: unknown }> = [{ depth: 0, value }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (current.depth > MAX_SEMANTIC_INPUT_JSON_DEPTH) {
      throw new Error(
        `${subject} exceed the ${MAX_SEMANTIC_INPUT_JSON_DEPTH}-level canonical JSON depth limit`,
      );
    }
    if (nodes > MAX_SEMANTIC_INPUT_JSON_NODES) {
      throw new Error(
        `${subject} exceed the ${MAX_SEMANTIC_INPUT_JSON_NODES.toLocaleString("en-US")} canonical JSON node limit`,
      );
    }
    const candidate = current.value;
    if (Array.isArray(candidate)) {
      for (let index = 0; index < candidate.length; index += 1) {
        stack.push({ depth: current.depth + 1, value: candidate[index] });
      }
    } else if (candidate !== null && typeof candidate === "object") {
      for (const child of Object.values(candidate as Record<string, unknown>)) {
        stack.push({ depth: current.depth + 1, value: child });
      }
    }
  }
}
