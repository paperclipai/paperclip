import { PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA } from "../../vendor/paperclip-runner/index.js";

// Report only omissions we can establish locally. A runner rejection can have
// other causes. Do not echo the provider error or caller-supplied keys or values.
export function operationRejectionMessage(command: { action: string; input: Record<string, unknown> }) {
  const args = command.input.arguments;
  if (command.action === "tool" && command.input.name === "paperclip_finish"
    && args && typeof args === "object" && !Array.isArray(args)) {
    const missing = PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA.required.filter(
      (field) => !Object.hasOwn(args, field),
    );
    if (missing.length) {
      return `Runner rejected this operation. Missing required paperclip_finish fields: ${missing.join(", ")}.`;
    }
  }
  return "Runner rejected this operation; inspect the assignment and arguments before proceeding.";
}
