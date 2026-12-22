import { HttpError } from "../../../errors.js";
import { redactSensitiveText } from "../../../redaction.js";
import type { GovernedRestRequest } from "../rest-transport.js";
import { PUBMED_API_URL, pubmedOperations } from "./catalog.js";
export {
  PUBMED_API_KEY_METHOD,
  PUBMED_API_URL,
  PUBMED_PUBLIC_METHOD,
  PUBMED_TOOLS,
  isCurrentPubmedCatalogEntry,
  isPubmedConnection,
  pubmedRisk,
} from "./catalog.js";

export type PubmedRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractOptionalApiKey(headers: Record<string, string>): string | null {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" && typeof value === "string") {
      const stripped = value.replace(/^Bearer\s+/i, "").trim();
      if (stripped) return stripped;
    }
    if ((lower === "x-api-key" || lower === "api-key") && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function redactToken(text: string, apiKey: string | null): string {
  let out = redactSensitiveText(text);
  if (apiKey && apiKey.length >= 4) {
    out = out.split(apiKey).join("[REDACTED]");
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function sanitizeValue(value: unknown, apiKey: string | null): unknown {
  if (typeof value === "string") return redactToken(value, apiKey);
  if (Array.isArray(value)) return value.map(item => sanitizeValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.toLowerCase() === "api_key" || k.toLowerCase() === "api-key") continue;
      out[k] = sanitizeValue(v, apiKey);
    }
    return out;
  }
  return value;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : "";
    });
}

function stripXmlTags(input: string): string {
  return decodeXmlEntities(input.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
}

function firstTagText(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = xml.match(re);
  if (!match) return null;
  const cleaned = stripXmlTags(match[1]!);
  return cleaned || null;
}

function parsePubmedArticleXml(xml: string, pmid: string) {
  if (!/<PubmedArticle\b/i.test(xml)) {
    throw failure(404, "pubmed_article_not_found", `PubMed article ${pmid} was not found.`);
  }
  const title = firstTagText(xml, "ArticleTitle") ?? "";
  const journal = firstTagText(xml, "Title") ?? "";

  const abstractSections: string[] = [];
  const absRegex = /<AbstractText(?:\s+([^>]*))?>([\s\S]*?)<\/AbstractText>/gi;
  let absMatch: RegExpExecArray | null;
  while ((absMatch = absRegex.exec(xml)) !== null) {
    const attrs = absMatch[1] ?? "";
    const labelMatch = attrs.match(/\bLabel="([^"]+)"/i);
    const body = stripXmlTags(absMatch[2]!);
    if (!body) continue;
    abstractSections.push(labelMatch ? `${decodeXmlEntities(labelMatch[1]!)}: ${body}` : body);
  }

  const pubDateBlock = xml.match(/<JournalIssue[\s\S]*?<PubDate>([\s\S]*?)<\/PubDate>/i)?.[1] ?? "";
  const year = firstTagText(pubDateBlock, "Year") ?? firstTagText(pubDateBlock, "MedlineDate");
  const month = firstTagText(pubDateBlock, "Month");
  const day = firstTagText(pubDateBlock, "Day");
  const pubDate = [year, month, day].filter(Boolean).join(" ") || null;

  const authors: string[] = [];
  const authorRegex = /<Author\b[^>]*>([\s\S]*?)<\/Author>/gi;
  let authorMatch: RegExpExecArray | null;
  while ((authorMatch = authorRegex.exec(xml)) !== null && authors.length < 50) {
    const block = authorMatch[1]!;
    const collective = firstTagText(block, "CollectiveName");
    if (collective) {
      authors.push(collective);
      continue;
    }
    const last = firstTagText(block, "LastName");
    const initials = firstTagText(block, "Initials") ?? firstTagText(block, "ForeName");
    const full = [last, initials].filter(Boolean).join(" ");
    if (full) authors.push(full);
  }

  const meshTerms: string[] = [];
  const meshRegex = /<DescriptorName\b[^>]*>([\s\S]*?)<\/DescriptorName>/gi;
  let meshMatch: RegExpExecArray | null;
  while ((meshMatch = meshRegex.exec(xml)) !== null && meshTerms.length < 50) {
    const term = stripXmlTags(meshMatch[1]!);
    if (term) meshTerms.push(term);
  }

  const pubmedDataBlock = xml.match(/<PubmedData\b[^>]*>([\s\S]*?)<\/PubmedData>/i)?.[1] ?? "";
  const pubmedDataWithoutRefs = pubmedDataBlock.replace(/<ReferenceList\b[^>]*>[\s\S]*?<\/ReferenceList>/gi, "");
  const articleIdListBlock = pubmedDataWithoutRefs.match(/<ArticleIdList\b[^>]*>([\s\S]*?)<\/ArticleIdList>/i)?.[1] ?? "";
  const doi = articleIdListBlock.match(/<ArticleId\s+IdType="doi">([\s\S]*?)<\/ArticleId>/i)?.[1]?.trim() ?? null;
  const pmcId = articleIdListBlock.match(/<ArticleId\s+IdType="pmc">([\s\S]*?)<\/ArticleId>/i)?.[1]?.trim() ?? null;

  return {
    pmid,
    title,
    abstract: abstractSections.join("\n\n") || null,
    journal: journal || null,
    pubDate,
    authors,
    meshTerms,
    doi: doi ? decodeXmlEntities(doi) : null,
    pmcId: pmcId ? decodeXmlEntities(pmcId) : null,
    url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
  };
}

async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw failure(502, "pubmed_output_limit", "PubMed response exceeded 4 MiB. Narrow your query or PMID list.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        throw failure(504, "pubmed_deadline_exceeded", "The PubMed request was cancelled or timed out.");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw failure(502, "pubmed_output_limit", "PubMed response exceeded 4 MiB. Narrow your query or PMID list.");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return merged.toString("utf8");
}

export function pubmedClient(
  headers: Record<string, string>,
  request: PubmedRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractOptionalApiKey(headers);

  async function fetchNcbi(
    endpoint: string,
    query: Record<string, string | number | undefined>,
    expect: "json" | "xml",
  ): Promise<unknown> {
    if (signal.aborted || Date.now() >= deadlineAt) {
      throw failure(504, "pubmed_deadline_exceeded", "The PubMed request timed out.");
    }
    const url = new URL(`${PUBMED_API_URL}/${endpoint}`);
    if (url.origin !== "https://eutils.ncbi.nlm.nih.gov" || !url.pathname.startsWith("/entrez/eutils/")) {
      throw failure(400, "pubmed_invalid_endpoint", "Unexpected PubMed endpoint.");
    }
    url.searchParams.set("tool", "paperclip");
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && String(v) !== "") {
        url.searchParams.set(k, String(v));
      }
    }
    if (apiKey) {
      url.searchParams.set("api_key", apiKey);
    }

    const remainingMs = Math.max(1, deadlineAt - Date.now());
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
    let response: Response;
    try {
      response = await request(url.toString(), {
        method: "GET",
        headers: {
          Accept: expect === "json" ? "application/json" : "application/xml, text/xml",
          "User-Agent": "Paperclip",
        },
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch (err) {
      if (signal.aborted || combinedSignal.aborted) {
        throw failure(504, "pubmed_deadline_exceeded", "The PubMed request timed out.");
      }
      const msg = err instanceof Error ? redactToken(err.message, apiKey) : "Network error contacting PubMed.";
      throw failure(502, "pubmed_request_failed", `PubMed request failed: ${msg}`);
    }

    const text = await readBoundedText(response, combinedSignal, MAX_BYTES);
    if (!response.ok) {
      const status = [400, 401, 403, 404, 429].includes(response.status) ? response.status : 502;
      const hint = status === 429
        ? "PubMed rate limited this request (3 req/s without an API key, 10 req/s with an NCBI API key). Wait before retrying."
        : status === 401 || status === 403
          ? "PubMed rejected the NCBI API key. Check the key or reconnect using the public endpoint."
          : `PubMed returned HTTP ${response.status}.`;
      throw failure(status, "pubmed_request_failed", redactToken(hint, apiKey));
    }

    if (expect === "xml") return text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw failure(502, "pubmed_invalid_response", "PubMed returned invalid JSON.");
    }
    const parsedRec = record(parsed);
    if (typeof parsedRec.error === "string" && parsedRec.error.trim()) {
      const isRateLimit = /rate limit/i.test(parsedRec.error);
      throw failure(
        isRateLimit ? 429 : 502,
        "pubmed_request_failed",
        redactToken(
          isRateLimit
            ? "PubMed rate limited this request. Wait before retrying."
            : `PubMed error: ${parsedRec.error}`,
          apiKey,
        ),
      );
    }
    return parsed;
  }

  async function probe() {
    const raw = record(await fetchNcbi("einfo.fcgi", { db: "pubmed", retmode: "json" }, "json"));
    const einfo = record(raw.einforesult);
    const dbinfo = einfo.dbinfo;
    if (!Array.isArray(dbinfo) || dbinfo.length === 0) {
      throw failure(502, "pubmed_invalid_response", "PubMed did not return valid database metadata.");
    }
    const info = record(dbinfo[0]);
    if (info.dbname !== "pubmed") {
      throw failure(502, "pubmed_invalid_response", "PubMed probe returned unexpected database metadata.");
    }
    return sanitizeValue({
      dbName: info.dbname,
      menuName: info.menuname ?? "PubMed",
      count: info.count ?? null,
      lastUpdate: info.lastupdate ?? null,
      dbBuild: info.dbbuild ?? null,
    }, apiKey);
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = pubmedOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "pubmed_tool_not_found", "PubMed action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) throw failure(422, "pubmed_arguments_invalid", "Invalid PubMed action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "pubmed_search_articles": {
        const query: Record<string, string | number | undefined> = {
          db: "pubmed",
          retmode: "json",
          term: String(args.term),
          retmax: typeof args.retmax === "number" ? args.retmax : 20,
          retstart: typeof args.retstart === "number" ? args.retstart : 0,
          sort: typeof args.sort === "string" ? args.sort : undefined,
        };
        if (typeof args.mindate === "string" || typeof args.maxdate === "string") {
          query.datetype = "pdat";
          if (typeof args.mindate === "string") query.mindate = args.mindate;
          if (typeof args.maxdate === "string") query.maxdate = args.maxdate;
        }
        const raw = record(await fetchNcbi("esearch.fcgi", query, "json"));
        const res = record(raw.esearchresult);
        if (!Array.isArray(res.idlist)) {
          throw failure(502, "pubmed_invalid_response", "PubMed search returned an invalid idlist.");
        }
        result = {
          count: Number(res.count ?? res.idlist.length),
          retmax: Number(res.retmax ?? query.retmax),
          retstart: Number(res.retstart ?? query.retstart),
          pmids: res.idlist.filter((id): id is string => typeof id === "string"),
          queryTranslation: typeof res.querytranslation === "string" ? res.querytranslation : null,
        };
        break;
      }
      case "pubmed_get_article_summaries": {
        const pmids = args.pmids as string[];
        const raw = record(await fetchNcbi("esummary.fcgi", {
          db: "pubmed",
          retmode: "json",
          id: pmids.join(","),
        }, "json"));
        const res = record(raw.result);
        if (!Array.isArray(res.uids)) {
          throw failure(502, "pubmed_invalid_response", "PubMed summary returned an invalid uids list.");
        }
        const articles = res.uids
          .filter((uid): uid is string => typeof uid === "string")
          .map(uid => {
            const item = record(res[uid]);
            const rawAuthors = Array.isArray(item.authors) ? item.authors : [];
            const authors = rawAuthors
              .map(a => record(a).name)
              .filter((n): n is string => typeof n === "string");
            const articleIds = Array.isArray(item.articleids) ? item.articleids : [];
            const doi = articleIds.find(a => record(a).idtype === "doi");
            const pmc = articleIds.find(a => record(a).idtype === "pmc");
            return {
              pmid: uid,
              title: typeof item.title === "string" ? item.title : "",
              pubDate: typeof item.pubdate === "string" ? item.pubdate : null,
              epubDate: typeof item.epubdate === "string" ? item.epubdate : null,
              source: typeof item.source === "string" ? item.source : null,
              fullJournalName: typeof item.fulljournalname === "string" ? item.fulljournalname : null,
              authors,
              lastAuthor: typeof item.lastauthor === "string" ? item.lastauthor : null,
              volume: typeof item.volume === "string" ? item.volume : null,
              issue: typeof item.issue === "string" ? item.issue : null,
              pages: typeof item.pages === "string" ? item.pages : null,
              doi: doi ? String(record(doi).value ?? "") || null : null,
              pmcId: pmc ? String(record(pmc).value ?? "") || null : null,
              pubType: Array.isArray(item.pubtype) ? item.pubtype.filter((t): t is string => typeof t === "string") : [],
              url: `https://pubmed.ncbi.nlm.nih.gov/${uid}/`,
            };
          });
        result = { count: articles.length, articles };
        break;
      }
      case "pubmed_get_article_abstract": {
        const id = String(args.pmid);
        const xml = String(await fetchNcbi("efetch.fcgi", {
          db: "pubmed",
          retmode: "xml",
          id,
        }, "xml"));
        result = parsePubmedArticleXml(xml, id);
        break;
      }
      case "pubmed_find_related_articles": {
        const id = String(args.pmid);
        const linkname = typeof args.linkname === "string" ? args.linkname : "pubmed_pubmed";
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const raw = record(await fetchNcbi("elink.fcgi", {
          dbfrom: "pubmed",
          db: "pubmed",
          retmode: "json",
          id,
          linkname,
        }, "json"));
        if (!Array.isArray(raw.linksets)) {
          throw failure(502, "pubmed_invalid_response", "PubMed ELink returned an invalid linksets array.");
        }
        const firstSet = record(raw.linksets[0]);
        const linksetdbs = Array.isArray(firstSet.linksetdbs) ? firstSet.linksetdbs : [];
        const matchingDb = linksetdbs.find(entry => record(entry).linkname === linkname) ?? linksetdbs[0];
        const rawLinks = matchingDb && Array.isArray(record(matchingDb).links) ? record(matchingDb).links as unknown[] : [];
        const relatedPmids = rawLinks
          .map(link => (typeof link === "string" || typeof link === "number" ? String(link) : ""))
          .filter(v => /^\d+$/.test(v) && v !== id)
          .slice(0, limit);
        result = {
          pmid: id,
          linkName: linkname,
          count: relatedPmids.length,
          relatedPmids,
        };
        break;
      }
      case "pubmed_get_database_info": {
        const raw = record(await fetchNcbi("einfo.fcgi", { db: "pubmed", retmode: "json" }, "json"));
        const einfo = record(raw.einforesult);
        const dbinfo = einfo.dbinfo;
        if (!Array.isArray(dbinfo) || dbinfo.length === 0) {
          throw failure(502, "pubmed_invalid_response", "PubMed database info response was malformed.");
        }
        const info = record(dbinfo[0]);
        const fieldList = Array.isArray(info.fieldlist) ? info.fieldlist : [];
        result = {
          dbName: typeof info.dbname === "string" ? info.dbname : "pubmed",
          menuName: typeof info.menuname === "string" ? info.menuname : "PubMed",
          description: typeof info.description === "string" ? info.description : null,
          count: typeof info.count === "string" || typeof info.count === "number" ? Number(info.count) : null,
          lastUpdate: typeof info.lastupdate === "string" ? info.lastupdate : null,
          dbBuild: typeof info.dbbuild === "string" ? info.dbbuild : null,
          fields: fieldList.slice(0, 50).map(f => {
            const field = record(f);
            return {
              name: typeof field.name === "string" ? field.name : "",
              fullName: typeof field.fullname === "string" ? field.fullname : "",
              description: typeof field.description === "string" ? field.description : "",
            };
          }),
        };
        break;
      }
      default:
        throw failure(404, "pubmed_tool_not_found", "PubMed action not found.");
    }

    return sanitizeValue(result, apiKey);
  }

  return { probe, invoke };
}
