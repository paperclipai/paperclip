export function userDisplayName(id: string, name: string | null): string | null {
  if (id === "local-board" && (name === "Board" || name === "Local Board")) return "Local user";
  return name;
}
