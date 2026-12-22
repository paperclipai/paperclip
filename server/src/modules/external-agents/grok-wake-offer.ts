import { McpOAuthError } from "../../services/public-mcp/oauth.js";

type GrokWakeReceipt = {
  assignmentId?: string | null;
  [key: string]: unknown;
};

type GrokAssignment = {
  status: string;
  [key: string]: unknown;
};

/** Attach an offer only while the acknowledged wake still has current authority. */
export async function maybeIncludeGrokWakeOffer<TReceipt extends GrokWakeReceipt, TAssignment extends GrokAssignment>(
  receipt: TReceipt,
  includeAssignment: boolean,
  readAssignment: (assignmentId: string) => Promise<TAssignment>,
): Promise<Record<string, unknown>> {
  if (!includeAssignment || !receipt.assignmentId) return receipt;

  const noLongerAvailable = () => {
    const { assignmentId: _assignmentId, ...contact } = receipt;
    return { ...contact, offerAvailable: false };
  };

  try {
    const assignment = await readAssignment(receipt.assignmentId);
    if (assignment.status !== "offered") return noLongerAvailable();
    return { ...receipt, assignment };
  } catch (error) {
    if (error instanceof McpOAuthError && error.code === "access_denied" && error.status === 409) {
      return noLongerAvailable();
    }
    throw error;
  }
}
