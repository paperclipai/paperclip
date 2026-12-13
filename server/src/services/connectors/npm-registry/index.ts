import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  NPM_DOWNLOADS_BASE_URL,
  NPM_REGISTRY_BASE_URL,
  type NpmRegistryToolName,
} from "./catalog.js";

export {
  NPM_DOWNLOADS_BASE_URL,
  NPM_REGISTRY_BASE_URL,
  NPM_REGISTRY_METHOD,
  NPM_REGISTRY_TOOLS,
  isCurrentNpmRegistryCatalogEntry,
  isNpmRegistryConnection,
  npmRegistryRisk,
  type NpmRegistryToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const PUBLIC_SENTINEL = "__paperclip_npm_public_unauthenticated_sentinel__";
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,213}$/;
const VERSION_OR_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const PERIOD_PATTERN = /^(?:last-day|last-week|last-month|\d{4}-\d{2}-\d{2}(?::\d{4}-\d{2}-\d{2})?)$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "npm_registry_invalid_arguments",
      });
    }
  }
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "npm_registry_invalid_arguments",
    });
  }
  return value;
}

function requiredText(obj: Record<string, unknown>): string {
  const value = obj.text;
  if (typeof value !== "string") {
    throw new HttpError(422, "text must be a non-empty string.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, "text must be 1 to 200 characters without line breaks.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  return trimmed;
}

function requiredPackageName(obj: Record<string, unknown>): string {
  const raw = obj.package_name;
  if (typeof raw !== "string") {
    throw new HttpError(422, "package_name must be a valid npm package name.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 214 || normalized.includes("..") || !PACKAGE_NAME_PATTERN.test(normalized)) {
    throw new HttpError(422, `package_name "${raw}" is not a valid npm package name.`, {
      code: "npm_registry_invalid_arguments",
    });
  }
  return normalized;
}

function optionalVersion(obj: Record<string, unknown>): string {
  const raw = obj.version;
  if (raw === undefined) return "latest";
  if (typeof raw !== "string") {
    throw new HttpError(422, "version must be a valid semver version or dist-tag.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..") || !VERSION_OR_TAG_PATTERN.test(trimmed)) {
    throw new HttpError(422, `version "${raw}" is not a valid semver version or dist-tag.`, {
      code: "npm_registry_invalid_arguments",
    });
  }
  return trimmed;
}

function optionalPeriod(obj: Record<string, unknown>): string {
  const raw = obj.period;
  if (raw === undefined) return "last-week";
  if (typeof raw !== "string") {
    throw new HttpError(422, "period must be last-day, last-week, last-month, YYYY-MM-DD, or YYYY-MM-DD:YYYY-MM-DD.", {
      code: "npm_registry_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!PERIOD_PATTERN.test(trimmed)) {
    throw new HttpError(422, `period "${raw}" is not a valid npm downloads period.`, {
      code: "npm_registry_invalid_arguments",
    });
  }
  return trimmed;
}

function npmHttpError(status: number): HttpError {
  if (status === 404) {
    return new HttpError(404, "npm package or download range was not found.", {
      code: "npm_registry_not_found",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "npm registry rejected the query parameters.", {
      code: "npm_registry_invalid_request",
    });
  }
  if (status === 429) {
    return new HttpError(429, "npm registry rate limit was exceeded.", {
      code: "npm_registry_rate_limited",
    });
  }
  return new HttpError(502, `npm registry returned HTTP ${status}.`, {
    code: "npm_registry_upstream_error",
  });
}

function parseSearchResponse(body: unknown, from: number) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "npm registry returned an invalid search payload.", {
      code: "npm_registry_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.objects)) {
    throw new HttpError(502, "npm registry search payload is missing objects array.", {
      code: "npm_registry_invalid_response",
    });
  }
  const packages = record.objects.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(502, "npm registry returned a malformed search entry.", {
        code: "npm_registry_invalid_response",
      });
    }
    const obj = entry as Record<string, unknown>;
    const pkg = obj.package && typeof obj.package === "object" && !Array.isArray(obj.package)
      ? (obj.package as Record<string, unknown>)
      : null;
    if (!pkg || typeof pkg.name !== "string") {
      throw new HttpError(502, "npm registry search entry is missing package metadata.", {
        code: "npm_registry_invalid_response",
      });
    }
    const downloads = obj.downloads && typeof obj.downloads === "object" && !Array.isArray(obj.downloads)
      ? (obj.downloads as Record<string, unknown>)
      : null;
    return {
      name: pkg.name,
      version: typeof pkg.version === "string" ? pkg.version : null,
      description: typeof pkg.description === "string" ? pkg.description : null,
      keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter(k => typeof k === "string") : [],
      date: typeof pkg.date === "string" ? pkg.date : null,
      weeklyDownloads: typeof downloads?.weekly === "number" ? downloads.weekly : null,
      monthlyDownloads: typeof downloads?.monthly === "number" ? downloads.monthly : null,
      searchScore: typeof obj.searchScore === "number" ? obj.searchScore : null,
    };
  });
  const total = typeof record.total === "number" && Number.isInteger(record.total) ? record.total : null;
  const nextFrom = total !== null && from + packages.length < total && from + packages.length <= 10000
    ? from + packages.length
    : null;
  const hasMore = total !== null ? from + packages.length < total && nextFrom !== null : null;
  return {
    count: packages.length,
    total,
    from,
    hasMore,
    nextFrom,
    packages,
  };
}

function parsePackageVersionResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "npm registry returned an invalid package manifest.", {
      code: "npm_registry_invalid_response",
    });
  }
  const pkg = body as Record<string, unknown>;
  if (typeof pkg.name !== "string" || typeof pkg.version !== "string") {
    throw new HttpError(502, "npm package manifest is missing name or version.", {
      code: "npm_registry_invalid_response",
    });
  }
  const dist = pkg.dist && typeof pkg.dist === "object" && !Array.isArray(pkg.dist)
    ? (pkg.dist as Record<string, unknown>)
    : null;
  const repo = pkg.repository && typeof pkg.repository === "object" && !Array.isArray(pkg.repository)
    ? (pkg.repository as Record<string, unknown>).url
    : typeof pkg.repository === "string"
      ? pkg.repository
      : null;
  return {
    name: pkg.name,
    version: pkg.version,
    description: typeof pkg.description === "string" ? pkg.description : null,
    license: typeof pkg.license === "string" ? pkg.license : null,
    homepage: typeof pkg.homepage === "string" ? pkg.homepage : null,
    repository: typeof repo === "string" ? repo : null,
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter(k => typeof k === "string") : [],
    dependencies: pkg.dependencies && typeof pkg.dependencies === "object" && !Array.isArray(pkg.dependencies)
      ? pkg.dependencies
      : {},
    peerDependencies: pkg.peerDependencies && typeof pkg.peerDependencies === "object" && !Array.isArray(pkg.peerDependencies)
      ? pkg.peerDependencies
      : {},
    engines: pkg.engines && typeof pkg.engines === "object" && !Array.isArray(pkg.engines) ? pkg.engines : null,
    dist: dist
      ? {
          tarball: typeof dist.tarball === "string" ? dist.tarball : null,
          shasum: typeof dist.shasum === "string" ? dist.shasum : null,
          fileCount: typeof dist.fileCount === "number" ? dist.fileCount : null,
          unpackedSize: typeof dist.unpackedSize === "number" ? dist.unpackedSize : null,
        }
      : null,
  };
}

function parseDistTagsResponse(body: unknown): Record<string, string> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "npm registry returned an invalid dist-tags map.", {
      code: "npm_registry_invalid_response",
    });
  }
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) {
    throw new HttpError(502, "npm registry returned an empty dist-tags map.", {
      code: "npm_registry_invalid_response",
    });
  }
  const out: Record<string, string> = {};
  for (const [tag, ver] of entries) {
    if (typeof ver !== "string") {
      throw new HttpError(502, "npm registry returned a malformed dist-tag entry.", {
        code: "npm_registry_invalid_response",
      });
    }
    Object.defineProperty(out, tag, { value: ver, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function parseDownloadsPointResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "npm downloads API returned an invalid point response.", {
      code: "npm_registry_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.downloads !== "number" || !Number.isFinite(record.downloads) || typeof record.package !== "string") {
    throw new HttpError(502, "npm downloads point payload is missing downloads count or package.", {
      code: "npm_registry_invalid_response",
    });
  }
  return {
    package: record.package,
    downloads: record.downloads,
    start: typeof record.start === "string" ? record.start : null,
    end: typeof record.end === "string" ? record.end : null,
  };
}

function parseDownloadsRangeResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "npm downloads API returned an invalid range response.", {
      code: "npm_registry_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.package !== "string" || !Array.isArray(record.downloads)) {
    throw new HttpError(502, "npm downloads range payload is missing package or downloads array.", {
      code: "npm_registry_invalid_response",
    });
  }
  const days = record.downloads.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(502, "npm downloads range contains a malformed day entry.", {
        code: "npm_registry_invalid_response",
      });
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.day !== "string" || typeof item.downloads !== "number" || !Number.isFinite(item.downloads)) {
      throw new HttpError(502, "npm downloads range entry is missing day or downloads count.", {
        code: "npm_registry_invalid_response",
      });
    }
    return { day: item.day, downloads: item.downloads };
  });
  const totalDownloads = days.reduce((sum, item) => sum + item.downloads, 0);
  return {
    package: record.package,
    start: typeof record.start === "string" ? record.start : null,
    end: typeof record.end === "string" ? record.end : null,
    dayCount: days.length,
    totalDownloads,
    downloads: days,
  };
}

export function npmRegistryClient(
  _headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    return request(url, { ...init, headers: reqHeaders });
  };

  const sharedErrors = {
    credentialMissing: {
      code: "npm_registry_credential_missing",
      message: "npm Registry transport initialization failed.",
    },
    invalidEndpoint: {
      code: "npm_registry_invalid_endpoint",
      message: "npm Registry request resolved outside the allowed API origin.",
    },
    deadlineExceeded: {
      code: "npm_registry_deadline_exceeded",
      message: "npm Registry request exceeded its deadline.",
    },
    inputLimit: {
      code: "npm_registry_input_limit",
      message: "npm Registry request body exceeded the 4 MiB limit.",
    },
    outputLimit: {
      code: "npm_registry_output_limit",
      message: "npm Registry response exceeded the 4 MiB limit.",
    },
    outcomeUnknown: {
      code: "npm_registry_outcome_unknown",
      transportMessage: () => "npm Registry read request failed due to a network or transport error.",
      serverErrorMessage: "npm Registry returned an unexpected server error.",
      interruptedMessage: "npm Registry response stream was interrupted.",
      unparseableWriteMessage: "npm Registry returned an unparseable response.",
    },
    invalidResponse: {
      code: "npm_registry_invalid_response",
      message: "npm Registry returned invalid JSON.",
    },
    httpError: npmHttpError,
  };

  const registryTransport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${PUBLIC_SENTINEL}` },
    request: wireRequest,
    baseUrl: NPM_REGISTRY_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: sharedErrors,
  });

  const downloadsTransport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${PUBLIC_SENTINEL}` },
    request: wireRequest,
    baseUrl: NPM_DOWNLOADS_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: sharedErrors,
  });

  async function probe() {
    const { body } = await registryTransport.send({
      path: "/-/v1/search",
      method: "GET",
      query: { text: "npm", size: 1 },
    });
    const parsed = parseSearchResponse(body, 0);
    return registryTransport.sanitize({
      connected: true,
      registry: NPM_REGISTRY_BASE_URL,
      sampleCount: parsed.count,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as NpmRegistryToolName) {
      case "npm_registry_search_packages": {
        assertAllowedKeys(args, ["text", "size", "from"]);
        const text = requiredText(args);
        const size = optionalInt(args, "size", 1, 50) ?? 20;
        const from = optionalInt(args, "from", 0, 10000) ?? 0;
        const { body } = await registryTransport.send({
          path: "/-/v1/search",
          method: "GET",
          query: { text, size, from },
        });
        return registryTransport.sanitize(parseSearchResponse(body, from));
      }

      case "npm_registry_get_package_version": {
        assertAllowedKeys(args, ["package_name", "version"]);
        const pkg = requiredPackageName(args);
        const version = optionalVersion(args);
        const { body } = await registryTransport.send({
          path: `/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}`,
          method: "GET",
        });
        return registryTransport.sanitize(parsePackageVersionResponse(body));
      }

      case "npm_registry_get_dist_tags": {
        assertAllowedKeys(args, ["package_name"]);
        const pkg = requiredPackageName(args);
        const { body } = await registryTransport.send({
          path: `/-/package/${encodeURIComponent(pkg)}/dist-tags`,
          method: "GET",
        });
        return registryTransport.sanitize({
          package: pkg,
          distTags: parseDistTagsResponse(body),
        });
      }

      case "npm_registry_get_downloads_point": {
        assertAllowedKeys(args, ["package_name", "period"]);
        const pkg = requiredPackageName(args);
        const period = optionalPeriod(args);
        const { body } = await downloadsTransport.send({
          path: `/downloads/point/${period}/${pkg}`,
          method: "GET",
        });
        return downloadsTransport.sanitize(parseDownloadsPointResponse(body));
      }

      case "npm_registry_get_downloads_range": {
        assertAllowedKeys(args, ["package_name", "period"]);
        const pkg = requiredPackageName(args);
        const period = optionalPeriod(args);
        const { body } = await downloadsTransport.send({
          path: `/downloads/range/${period}/${pkg}`,
          method: "GET",
        });
        return downloadsTransport.sanitize(parseDownloadsRangeResponse(body));
      }

      default:
        throw new HttpError(404, `Unknown npm Registry tool: ${name}`, {
          code: "npm_registry_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
