// One public web search chosen by the human answering a personal interview.
// The destination is operator configuration or the named public catalog method,
// never an address supplied by an agent, a web result or the signup domain.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getConnectableAppDefinition } from "@paperclipai/shared";

export function interviewSearchProvider() {
  const endpoint = process.env.PAPERCLIP_INTERVIEW_SEARCH_MCP_URL?.trim();
  if (endpoint === "agent") return null;
  const catalog = getConnectableAppDefinition("exa")?.methods.find(method => method.key === "public-search");
  const url = new URL(endpoint || String(catalog?.defaults?.serverUrl));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Interview search requires a public HTTPS MCP endpoint");
  }
  return { url, name: endpoint ? url.hostname : "Exa", tool: process.env.PAPERCLIP_INTERVIEW_SEARCH_TOOL || "web_search_exa" };
}

export async function searchPublicWork(identity: { name: string; email: string }, provider: NonNullable<ReturnType<typeof interviewSearchProvider>>) {
  const client = new Client({ name: "paperclip-work-interview", version: "1" });
  const signal = AbortSignal.timeout(12_000);
  try {
    const transport = new StreamableHTTPClientTransport(provider.url, {
      requestInit: { redirect: "error" },
      fetch: (input, init) => fetch(input, { ...init, redirect: "error", signal }),
    });
    await client.connect(transport, { signal });
    const result = await client.callTool({
      name: provider.tool, arguments: {
        query: `Public professional profile, workplace and role for ${JSON.stringify(identity.name)} with work email ${JSON.stringify(identity.email)}`,
      },
    }, undefined, { signal });
    if (result.isError || !Array.isArray(result.content)) return null;
    const excerpts = result.content.flatMap(item => item.type === "text" && typeof item.text === "string" ? [item.text] : []);
    return excerpts.join("\n").trim().slice(0, 8000) || null;
  } catch {
    return null;
  } finally {
    await client.close().catch(() => {});
  }
}
