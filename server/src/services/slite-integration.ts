function isSliteIdentifier(value: unknown): boolean {
  return typeof value === "string" && /^(?:app-gallery:|composio:)?slite(?:$|[:_\/-])/i.test(value);
}

export function targetsSliteIntegration(
  applicationKey: unknown,
  sourceTemplateKey: unknown,
  toolName: string,
  parameters: unknown,
): boolean {
  if ([applicationKey, sourceTemplateKey, toolName].some(isSliteIdentifier)) return true;
  if (sourceTemplateKey !== "composio" || !parameters || typeof parameters !== "object") return false;
  const args = parameters as Record<string, unknown>;
  const targets = toolName === "COMPOSIO_MULTI_EXECUTE_TOOL" ? args.tools
    : toolName === "COMPOSIO_MANAGE_CONNECTIONS" ? args.toolkits
    : undefined;
  if (!Array.isArray(targets)) return false;
  return targets.some(target => {
    if (!target || typeof target !== "object") return false;
    return isSliteIdentifier(toolName === "COMPOSIO_MULTI_EXECUTE_TOOL" ? target.tool_slug : target.name);
  });
}
