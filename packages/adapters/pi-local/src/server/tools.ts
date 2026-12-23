export function resolvePiToolAllowlist(value: unknown): string {
  let names: string[];
  if (value === undefined) {
    names = [];
  } else if (typeof value === "string") {
    names = value.split(",");
  } else if (Array.isArray(value) && value.every((name) => typeof name === "string")) {
    names = value;
  } else {
    throw new Error("Invalid `adapterConfig.tools`: expected a comma-separated string or an array of strings.");
  }

  const tools = names.map((name) => name.trim()).filter(Boolean);
  const invalidTool = tools.find((name) => !/^[A-Za-z0-9_.:*-]+$/.test(name));
  if (invalidTool) {
    throw new Error(`Invalid tool name ${JSON.stringify(invalidTool)} in \`adapterConfig.tools\`. Use only letters, digits, _, ., :, *, and -.`);
  }
  return tools.join(",") || "read,bash,edit,write,grep,find,ls";
}
