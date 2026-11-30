import pc from "picocolors";
import type { Command } from "commander";
import {
  addBoardClientOptions,
  handleBoardError,
  isScriptOutput,
  parseJsonArg,
  readTextInput,
  resolveBoardClient,
  type BoardCommonOptions,
} from "./client.js";

interface SchemaCreateOptions extends BoardCommonOptions {
  file?: string;
  data?: string;
  description?: string;
}

export function registerBoardSchemaCommands(program: Command): void {
  const schemas = program.command("schemas").description("Manage versioned JSON schemas");

  addBoardClientOptions(
    schemas
      .command("list")
      .description("List available schemas for the company")
      .action(async (opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const items = await resolved.client.schemas.list();
          if (resolved.json) {
            console.log(JSON.stringify(items, null, 2));
            return;
          }
          if (items.length === 0) {
            console.log(pc.dim("(no schemas)"));
            return;
          }
          for (const item of items) {
            const origin = item.builtIn ? pc.dim(" [built-in]") : "";
            const desc = item.description ? pc.dim(` — ${item.description}`) : "";
            console.log(`  ${pc.cyan(item.ref)}${origin}${desc}`);
          }
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    schemas
      .command("inspect")
      .description("Inspect a schema definition by <name>@<version>")
      .argument("<ref>", "Schema reference (e.g. finding@1)")
      .action(async (ref: string, opts: BoardCommonOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const schema = await resolved.client.schemas.get(ref);
          if (resolved.json) {
            console.log(JSON.stringify(schema, null, 2));
            return;
          }
          console.log(pc.cyan(pc.bold(schema.ref)) + (schema.builtIn ? pc.dim(" [built-in]") : ""));
          if (schema.description) console.log(pc.dim(schema.description));
          console.log(JSON.stringify(schema.jsonSchema, null, 2));
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );

  addBoardClientOptions(
    schemas
      .command("create")
      .description("Register an immutable schema version (<name>@<version>)")
      .argument("<ref>", "Schema reference (e.g. security-finding@1)")
      .option("--file <path>", "Path to JSON schema file or '-' for stdin")
      .option("--data <json>", "Inline JSON schema object")
      .option("--description <text>", "Schema description")
      .action(async (ref: string, opts: SchemaCreateOptions) => {
        try {
          const resolved = resolveBoardClient(opts);
          const rawJson = opts.data ?? readTextInput(undefined, opts.file);
          if (!rawJson) {
            throw new Error("Provide a JSON schema via --file <path|-> or --data '<json>'.");
          }
          const parsed = parseJsonArg(rawJson, "JSON schema");
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("Schema definition must be a JSON object.");
          }
          const result = await resolved.client.schemas.create({
            ref,
            jsonSchema: parsed as Record<string, unknown>,
            ...(opts.description !== undefined ? { description: opts.description } : {}),
          });
          if (resolved.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (isScriptOutput(resolved)) {
            console.log(result.schema.ref);
            return;
          }
          const verb = result.created ? "Registered" : "Already registered (identical)";
          console.log(`${pc.green(verb)} ${pc.cyan(result.schema.ref)}`);
        } catch (err) {
          handleBoardError(err, opts);
        }
      }),
  );
}
