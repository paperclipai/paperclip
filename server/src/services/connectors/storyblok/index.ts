import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { STORYBLOK_API_URL } from "./catalog.js";

export {
  STORYBLOK_API_URL,
  STORYBLOK_METHOD,
  STORYBLOK_TOOLS,
  isCurrentStoryblokCatalogEntry,
  isStoryblokConnection,
  storyblokRisk,
} from "./catalog.js";

export type StoryblokRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "storyblok_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "storyblok_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw failure(422, "storyblok_invalid_input", `${field} must be a positive integer.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw failure(422, "storyblok_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure(422, "storyblok_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field);
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "storyblok_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function optionalContentObject(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "storyblok_invalid_input", "content must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function extractPat(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && v.trim()) {
      return v.trim().replace(/^Bearer\s+/i, "").trim();
    }
  }
  return "";
}

function summarizeSpace(raw: unknown) {
  const s = record(raw);
  return {
    id: typeof s.id === "number" ? s.id : null,
    name: typeof s.name === "string" ? s.name : null,
    plan: typeof s.plan === "string" ? s.plan : null,
    region: typeof s.region === "string" ? s.region : null,
    domain: typeof s.domain === "string" ? s.domain : null,
    createdAt: typeof s.created_at === "string" ? s.created_at : null,
    updatedAt: typeof s.updated_at === "string" ? s.updated_at : null,
  };
}

function summarizeStory(raw: unknown) {
  const s = record(raw);
  return {
    id: typeof s.id === "number" ? s.id : null,
    uuid: typeof s.uuid === "string" ? s.uuid : null,
    name: typeof s.name === "string" ? s.name : null,
    slug: typeof s.slug === "string" ? s.slug : null,
    fullSlug: typeof s.full_slug === "string" ? s.full_slug : null,
    isFolder: typeof s.is_folder === "boolean" ? s.is_folder : null,
    published: typeof s.published === "boolean" ? s.published : null,
    parentId: typeof s.parent_id === "number" ? s.parent_id : null,
    tagList: Array.isArray(s.tag_list) ? s.tag_list.filter((t): t is string => typeof t === "string") : [],
    createdAt: typeof s.created_at === "string" ? s.created_at : null,
    updatedAt: typeof s.updated_at === "string" ? s.updated_at : null,
    publishedAt: typeof s.published_at === "string" ? s.published_at : null,
  };
}

function summarizeSchemaField(raw: unknown) {
  const f = record(raw);
  const out: Record<string, unknown> = {
    type: typeof f.type === "string" ? f.type : null,
  };
  if (typeof f.required === "boolean") out.required = f.required;
  if (typeof f.pos === "number") out.pos = f.pos;
  if (typeof f.description === "string") out.description = f.description;
  if (typeof f.default_value === "string" || typeof f.default_value === "number" || typeof f.default_value === "boolean") {
    out.defaultValue = f.default_value;
  }
  if (Array.isArray(f.options)) {
    out.options = f.options.slice(0, 50).map((opt) => {
      const o = record(opt);
      return {
        name: typeof o.name === "string" ? o.name : null,
        value: typeof o.value === "string" ? o.value : null,
      };
    });
  }
  if (Array.isArray(f.component_whitelist)) {
    out.componentWhitelist = f.component_whitelist.filter((item): item is string => typeof item === "string").slice(0, 50);
  }
  return out;
}

function summarizeComponent(raw: unknown) {
  const c = record(raw);
  const rawSchema = c.schema && typeof c.schema === "object" && !Array.isArray(c.schema)
    ? (c.schema as Record<string, unknown>)
    : {};
  const schema: Record<string, unknown> = {};
  const keys = Object.keys(rawSchema);
  for (const key of keys) {
    schema[key] = summarizeSchemaField(rawSchema[key]);
  }
  return {
    id: typeof c.id === "number" ? c.id : null,
    name: typeof c.name === "string" ? c.name : null,
    displayName: typeof c.display_name === "string" ? c.display_name : null,
    isRoot: typeof c.is_root === "boolean" ? c.is_root : null,
    isNestable: typeof c.is_nestable === "boolean" ? c.is_nestable : null,
    schemaFields: keys,
    schema,
  };
}

function summarizeAsset(raw: unknown) {
  const a = record(raw);
  return {
    id: typeof a.id === "number" ? a.id : null,
    filename: typeof a.filename === "string" ? a.filename : null,
    shortFilename: typeof a.short_filename === "string" ? a.short_filename : null,
    contentType: typeof a.content_type === "string" ? a.content_type : null,
    contentLength: typeof a.content_length === "number" ? a.content_length : null,
    alt: typeof a.alt === "string" ? a.alt : null,
    createdAt: typeof a.created_at === "string" ? a.created_at : null,
  };
}

export function storyblokClient(
  headers: Record<string, string>,
  request: StoryblokRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const pat = extractPat(headers);

  // Storyblok Management API requires raw `Authorization: <pat>` with NO `Bearer ` prefix.
  // Pass `Bearer <pat>` into createGovernedRestTransport for secret redaction, then strip
  // the `Bearer ` prefix on the wire here.
  const storyblokRequest: StoryblokRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing.Authorization = pat;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: pat ? { Authorization: `Bearer ${pat}` } : {},
    request: storyblokRequest,
    baseUrl: STORYBLOK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "storyblok_credential_missing",
        message: "Storyblok Personal Access Token is missing. Reconnect Storyblok with a valid PAT.",
      },
      invalidEndpoint: {
        code: "storyblok_invalid_endpoint",
        message: "Unexpected Storyblok Management API endpoint.",
      },
      deadlineExceeded: {
        code: "storyblok_deadline_exceeded",
        message: "The Storyblok request timed out.",
      },
      inputLimit: {
        code: "storyblok_input_limit",
        message: "The Storyblok request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "storyblok_output_limit",
        message: "Storyblok response exceeded 4 MiB. Pass a smaller perPage.",
      },
      outcomeUnknown: {
        code: "storyblok_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Storyblok did not confirm the story write. Call storyblok_list_stories or storyblok_get_story before retrying."
            : "Storyblok did not return a result.",
        serverErrorMessage:
          "Storyblok reported a server error during a write. Call storyblok_list_stories before retrying.",
        interruptedMessage:
          "Storyblok response was interrupted. Call storyblok_list_stories before retrying writes.",
        unparseableWriteMessage:
          "Storyblok returned an unreadable write response. Call storyblok_list_stories before retrying.",
      },
      invalidResponse: {
        code: "storyblok_invalid_response",
        message: "Storyblok returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "storyblok_unauthorized", "Storyblok rejected the Personal Access Token.");
        }
        if (status === 404) return failure(404, "storyblok_not_found", "Storyblok space or story was not found.");
        if (status === 429) return failure(429, "storyblok_rate_limited", "Storyblok rate limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "storyblok_bad_request", "Storyblok rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "storyblok_http_error", `Storyblok returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/spaces/", method: "GET" });
    const spaces = record(res.body).spaces;
    if (!Array.isArray(spaces)) {
      throw failure(502, "storyblok_invalid_response", "Invalid Storyblok spaces probe response.");
    }
    return transport.sanitize({
      connected: true,
      spaceCount: spaces.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "storyblok_list_spaces": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/spaces/", method: "GET" });
        const spaces = record(res.body).spaces;
        if (!Array.isArray(spaces)) {
          throw failure(502, "storyblok_invalid_response", "Invalid Storyblok spaces list.");
        }
        result = {
          count: spaces.length,
          spaces: spaces.map(summarizeSpace),
        };
        break;
      }

      case "storyblok_list_stories": {
        const args = assertPlainObject(parameters, [
          "spaceId",
          "search",
          "startsWith",
          "withTag",
          "folderOnly",
          "page",
          "perPage",
        ]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const search = optionalNonEmptyString(args.search, "search");
        const startsWith = optionalNonEmptyString(args.startsWith, "startsWith");
        const withTag = optionalNonEmptyString(args.withTag, "withTag");
        const folderOnly = optionalBoolean(args.folderOnly, "folderOnly");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;

        const res = await transport.send({
          path: `/spaces/${spaceId}/stories`,
          method: "GET",
          query: {
            text_search: search,
            starts_with: startsWith,
            with_tag: withTag,
            folder_only: folderOnly ? 1 : undefined,
            page,
            per_page: perPage,
          },
        });
        const stories = record(res.body).stories;
        if (!Array.isArray(stories)) {
          throw failure(502, "storyblok_invalid_response", "Invalid Storyblok stories list.");
        }
        result = {
          page,
          perPage,
          count: stories.length,
          stories: stories.map(summarizeStory),
        };
        break;
      }

      case "storyblok_get_story": {
        const args = assertPlainObject(parameters, ["spaceId", "storyId"]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const storyId = requirePositiveInt(args.storyId, "storyId");

        const res = await transport.send({
          path: `/spaces/${spaceId}/stories/${storyId}`,
          method: "GET",
        });
        const story = record(record(res.body).story);
        if (typeof story.id !== "number") {
          throw failure(502, "storyblok_invalid_response", "Invalid Storyblok story detail payload.");
        }
        result = {
          ...summarizeStory(story),
          content: story.content && typeof story.content === "object" ? story.content : null,
        };
        break;
      }

      case "storyblok_list_components": {
        const args = assertPlainObject(parameters, ["spaceId", "search"]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const search = optionalNonEmptyString(args.search, "search");

        const res = await transport.send({
          path: `/spaces/${spaceId}/components`,
          method: "GET",
          query: { search },
        });
        const components = record(res.body).components;
        if (!Array.isArray(components)) {
          throw failure(502, "storyblok_invalid_response", "Invalid Storyblok components list.");
        }
        result = {
          count: components.length,
          components: components.map(summarizeComponent),
        };
        break;
      }

      case "storyblok_list_assets": {
        const args = assertPlainObject(parameters, ["spaceId", "search", "page", "perPage"]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const search = optionalNonEmptyString(args.search, "search");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;

        const res = await transport.send({
          path: `/spaces/${spaceId}/assets`,
          method: "GET",
          query: {
            search,
            page,
            per_page: perPage,
          },
        });
        const assets = record(res.body).assets;
        if (!Array.isArray(assets)) {
          throw failure(502, "storyblok_invalid_response", "Invalid Storyblok assets list.");
        }
        result = {
          page,
          perPage,
          count: assets.length,
          assets: assets.map(summarizeAsset),
        };
        break;
      }

      case "storyblok_create_story": {
        const args = assertPlainObject(parameters, [
          "spaceId",
          "name",
          "slug",
          "parentId",
          "isFolder",
          "content",
          "publish",
        ]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const storyName = requireNonEmptyString(args.name, "name");
        const slug = requireNonEmptyString(args.slug, "slug");
        if (!SLUG_RE.test(slug) || slug === "." || slug === "..") {
          throw failure(422, "storyblok_invalid_input", "slug must contain only letters, digits, dots, underscores, or hyphens.");
        }
        const parentId = optionalInt(args.parentId, "parentId", 0, Number.MAX_SAFE_INTEGER);
        const isFolder = optionalBoolean(args.isFolder, "isFolder");
        const content = optionalContentObject(args.content);
        const publish = optionalBoolean(args.publish, "publish");

        const storyPayload: Record<string, unknown> = { name: storyName, slug };
        if (parentId !== undefined) storyPayload.parent_id = parentId;
        if (isFolder !== undefined) storyPayload.is_folder = isFolder;
        if (content !== undefined) storyPayload.content = content;

        const body: Record<string, unknown> = { story: storyPayload };
        if (publish) body.publish = 1;

        const res = await transport.send({
          path: `/spaces/${spaceId}/stories`,
          method: "POST",
          jsonBody: body,
        });
        const created = record(record(res.body).story);
        if (typeof created.id !== "number") {
          throw failure(
            502,
            "storyblok_outcome_unknown",
            "Storyblok returned an incomplete create_story response without story.id. Call storyblok_list_stories before retrying.",
          );
        }
        result = summarizeStory(created);
        break;
      }

      case "storyblok_update_story": {
        const args = assertPlainObject(parameters, [
          "spaceId",
          "storyId",
          "name",
          "slug",
          "content",
          "publish",
        ]);
        const spaceId = requirePositiveInt(args.spaceId, "spaceId");
        const storyId = requirePositiveInt(args.storyId, "storyId");
        const storyName = optionalNonEmptyString(args.name, "name");
        const slug = optionalNonEmptyString(args.slug, "slug");
        if (slug !== undefined && (!SLUG_RE.test(slug) || slug === "." || slug === "..")) {
          throw failure(422, "storyblok_invalid_input", "slug must contain only letters, digits, dots, underscores, or hyphens.");
        }
        const content = optionalContentObject(args.content);
        const publish = optionalBoolean(args.publish, "publish");

        if (storyName === undefined && slug === undefined && content === undefined) {
          throw failure(422, "storyblok_invalid_input", "Provide at least one of name, slug, or content.");
        }

        const storyPayload: Record<string, unknown> = {};
        if (storyName !== undefined) storyPayload.name = storyName;
        if (slug !== undefined) storyPayload.slug = slug;
        if (content !== undefined) storyPayload.content = content;

        const body: Record<string, unknown> = { story: storyPayload };
        if (publish) body.publish = 1;

        const res = await transport.send({
          path: `/spaces/${spaceId}/stories/${storyId}`,
          method: "PUT",
          jsonBody: body,
        });
        const updated = record(record(res.body).story);
        if (typeof updated.id !== "number") {
          throw failure(
            502,
            "storyblok_outcome_unknown",
            "Storyblok returned an incomplete update_story response without story.id. Call storyblok_get_story before retrying.",
          );
        }
        result = summarizeStory(updated);
        break;
      }

      default:
        throw failure(404, "storyblok_unknown_tool", `Unknown Storyblok tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
