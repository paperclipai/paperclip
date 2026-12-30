import { createHmac } from "node:crypto";
import { resolveDecisionSigningSecret } from "./decision-signing.js";

export function issueDescriptionRevision(companyId: string, issueId: string, description: string) {
  const mac = createHmac("sha256", resolveDecisionSigningSecret())
    .update("paperclip.issue-description.v1:")
    .update(JSON.stringify([companyId, issueId, description]))
    .digest("hex");
  return `v1:hmac-sha256:${mac}`;
}
