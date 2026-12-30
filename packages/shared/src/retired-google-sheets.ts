/** Persisted Sheets robot records must never fall through to a stdio spawn. */
export function isRetiredGoogleSheetsRobotConnection(connection: {
  transport: string;
  config?: Record<string, unknown> | null;
}): boolean {
  return (
    connection.transport === "local_stdio" &&
    connection.config?.templateId === "paperclip.google-sheets"
  );
}

export const RETIRED_GOOGLE_SHEETS_ROBOT_MESSAGE =
  "This Google Sheets connection uses the retired Paperclip robot account method. The service-account Sheets path is no longer available: connect Google Sheets with a native Google MCP OAuth connector instead, then remove this connection.";