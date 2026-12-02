import type { Command } from "commander";
import { wikiCreateSchema, wikiEditSchema, wikiMoveSchema, wikiQuerySchema } from "@paperclipai/shared";
import {
  addCommonClientOptions, apiPath, handleCommandError, printOutput, resolveCommandContext, type BaseClientOptions,
} from "./common.js";

interface WikiOptions extends BaseClientOptions {
  title?: string;
  body?: string;
  baseRevisionId?: string;
  section?: string;
  parent?: string;
  keeper?: string;
  order?: string;
}

export function registerWikiCommands(program: Command) {
  const wiki = program.command("wiki").description("Read and maintain company knowledge");
  const command = (name: string, description: string) =>
    addCommonClientOptions(wiki.command(name).description(description), { includeCompany: true });

  async function run(opts: WikiOptions, request: (
    api: ReturnType<typeof resolveCommandContext>["api"], path: string,
  ) => Promise<unknown>) {
    try {
      const ctx = resolveCommandContext(opts, { requireCompany: true });
      const result = await request(ctx.api, apiPath`/api/companies/${ctx.companyId}/wiki`);
      printOutput(result, { json: ctx.json });
    } catch (error) {
      handleCommandError(error);
    }
  }

  command("list", "List Wiki pages").action((opts: WikiOptions) => run(opts, (api, path) => api.get(path)));
  command("get", "Read a Wiki page by ID or slug").argument("<page>")
    .action((page: string, opts: WikiOptions) => run(opts, (api, path) => api.get(`${path}/${encodeURIComponent(page)}`)));
  command("search", "Search Wiki titles and Markdown").argument("<query>")
    .action((query: string, opts: WikiOptions) => run(opts, (api, path) =>
      api.get(`${path}?${new URLSearchParams({ q: wikiQuerySchema.parse(query) })}`)));
  command("create", "Create a Wiki page")
    .requiredOption("--title <title>").option("--body <markdown>").option("--section <section>", "company or agent_notes")
    .option("--parent <id>", "Parent page ID").option("--keeper <agent-id>")
    .action((opts: WikiOptions) => run(opts, (api, path) => api.post(path, wikiCreateSchema.parse({
      title: opts.title, body: opts.body, section: opts.section, parentPageId: opts.parent, keeperAgentId: opts.keeper,
    }))));
  command("edit", "Edit the current revision of a Wiki page").argument("<page>")
    .requiredOption("--base-revision-id <id>", "latestRevisionId returned by wiki get")
    .option("--title <title>").option("--body <markdown>")
    .action((page: string, opts: WikiOptions) => run(opts, (api, path) =>
      api.patch(`${path}/${encodeURIComponent(page)}`, wikiEditSchema.parse({
        title: opts.title, body: opts.body, baseRevisionId: opts.baseRevisionId,
      }))));
  command("move", "Move a page within its section").argument("<page>")
    .option("--parent <id>", "Parent page ID. Omit to move to the section root")
    .requiredOption("--order <position>", "Zero-based position among siblings")
    .action((page: string, opts: WikiOptions) => run(opts, (api, path) =>
      api.patch(`${path}/${encodeURIComponent(page)}/move`, wikiMoveSchema.parse({
        parentPageId: opts.parent ?? null, sortOrder: opts.order?.trim() ? Number(opts.order) : NaN,
      }))));
}
