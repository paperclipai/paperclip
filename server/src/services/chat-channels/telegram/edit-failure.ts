import {
  ChatProviderEditUnconfirmedError,
  classifyChatPublicationError,
} from "../../chat-publication-errors.js";

export function telegramEditFailure(error: unknown): unknown {
  return classifyChatPublicationError(error, 1).kind === "delivery_unknown"
    ? new ChatProviderEditUnconfirmedError(error)
    : error;
}
