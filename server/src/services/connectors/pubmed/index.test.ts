import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PUBMED_API_KEY_METHOD,
  PUBMED_API_URL,
  PUBMED_PUBLIC_METHOD,
  PUBMED_TOOLS,
  isCurrentPubmedCatalogEntry,
  isPubmedConnection,
  pubmedClient,
  pubmedRisk,
} from "./index.js";

const SAMPLE_EINFO = {
  header: { type: "einfo", version: "0.3" },
  einforesult: {
    dbinfo: [
      {
        dbname: "pubmed",
        menuname: "PubMed",
        description: "PubMed bibliographic record",
        dbbuild: "Build-2026.12.12",
        count: "41586109",
        lastupdate: "2026/12/12 06:31",
        fieldlist: [{ name: "ALL", fullname: "All Fields", description: "All terms" }],
      },
    ],
  },
};

const SAMPLE_XML = `<?xml version="1.0" ?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID>39000000</PMID>
      <Article>
        <Journal>
          <JournalIssue><PubDate><Year>2024</Year><Month>Jun</Month><Day>23</Day></PubDate></JournalIssue>
          <Title>International journal of molecular sciences</Title>
        </Journal>
        <ArticleTitle>Combined Proteomic &amp; Metabolomic Analysis</ArticleTitle>
        <Abstract>
          <AbstractText Label="BACKGROUND">Test background text.</AbstractText>
          <AbstractText Label="RESULTS">Key findings here.</AbstractText>
        </Abstract>
        <AuthorList>
          <Author><LastName>Qin</LastName><Initials>G</Initials></Author>
          <Author><CollectiveName>Paperclip Consortium</CollectiveName></Author>
        </AuthorList>
      </Article>
      <MeshHeadingList>
        <MeshHeading><DescriptorName>Proteomics</DescriptorName></MeshHeading>
      </MeshHeadingList>
    </MedlineCitation>
    <PubmedData>
      <ArticleIdList>
        <ArticleId IdType="doi">10.3390/ijms25136877</ArticleId>
        <ArticleId IdType="pmc">PMC11241234</ArticleId>
      </ArticleIdList>
    </PubmedData>
  </PubmedArticle>
</PubmedArticleSet>`;

describe("PubMed REST connector", () => {
  it("resolves via restConnectorFor for public and API-key methods and rejects mismatches", () => {
    const publicConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "pubmed", connectionMethodKey: PUBMED_PUBLIC_METHOD, url: PUBMED_API_URL },
    };
    const keyConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "pubmed", methodKey: PUBMED_API_KEY_METHOD, url: `${PUBMED_API_URL}/` },
    };
    expect(isPubmedConnection(publicConn)).toBe(true);
    expect(isPubmedConnection(keyConn)).toBe(true);
    expect(restConnectorFor(publicConn)?.sourceTemplateKey).toBe("pubmed");
    expect(restConnectorFor(keyConn)?.sourceTemplateKey).toBe("pubmed");
    expect(isPubmedConnection({ transport: "mcp_remote", config: publicConn.config })).toBe(false);
    expect(isPubmedConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "pubmed", connectionMethodKey: PUBMED_PUBLIC_METHOD, url: "https://evil.test/entrez" },
    })).toBe(false);
  });

  it("exposes 5 read tools with current catalog hashes and fail-closed risk for unknown names", () => {
    expect(PUBMED_TOOLS).toHaveLength(5);
    for (const tool of PUBMED_TOOLS) {
      expect(pubmedRisk(tool.name)).toBe("read");
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(isCurrentPubmedCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, "read"),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: "read",
      })).toBe(true);
      expect(isCurrentPubmedCatalogEntry({
        toolName: tool.name,
        versionHash: "stale-hash",
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: "read",
      })).toBe(false);
    }
    expect(pubmedRisk("pubmed_unknown_tool")).toBe("destructive");
  });

  it("executes probe() and all 5 tools with exact outbound URLs, methods, and headers", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), headers: (init.headers as Record<string, string>) ?? {} });
      if (url.includes("/einfo.fcgi")) return Response.json(SAMPLE_EINFO);
      if (url.includes("/esearch.fcgi")) {
        return Response.json({
          esearchresult: { count: "42", retmax: "5", retstart: "0", idlist: ["39000000"], querytranslation: "crispr[All Fields]" },
        });
      }
      if (url.includes("/esummary.fcgi")) {
        return Response.json({
          result: {
            uids: ["39000000"],
            "39000000": {
              title: "Combined Proteomic Analysis",
              pubdate: "2024 Jun 23",
              source: "Int J Mol Sci",
              authors: [{ name: "Qin G" }],
              lastauthor: "Qin G",
              articleids: [{ idtype: "doi", value: "10.3390/ijms25136877" }, { idtype: "pmc", value: "PMC11241234" }],
              pubtype: ["Journal Article"],
            },
          },
        });
      }
      if (url.includes("/efetch.fcgi")) {
        return new Response(SAMPLE_XML, { status: 200, headers: { "content-type": "application/xml" } });
      }
      if (url.includes("/elink.fcgi")) {
        return Response.json({
          linksets: [{ linksetdbs: [{ linkname: "pubmed_pubmed_citedin", links: ["39000000", "40000001", "40000002"] }] }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = pubmedClient({}, request);
    expect(await client.probe()).toEqual({
      dbName: "pubmed",
      menuName: "PubMed",
      count: "41586109",
      lastUpdate: "2026/12/12 06:31",
      dbBuild: "Build-2026.12.12",
    });
    expect(calls[0]!.url).toBe(`${PUBMED_API_URL}/einfo.fcgi?tool=paperclip&db=pubmed&retmode=json`);
    expect(calls[0]!.method).toBe("GET");

    const search = await client.invoke("pubmed_search_articles", {
      term: "crispr",
      retmax: 5,
      sort: "pub_date",
      mindate: "2024/01/01",
      maxdate: "2024/12/31",
    });
    expect(search).toEqual({
      count: 42,
      retmax: 5,
      retstart: 0,
      pmids: ["39000000"],
      queryTranslation: "crispr[All Fields]",
    });
    expect(calls[1]!.url).toBe(
      `${PUBMED_API_URL}/esearch.fcgi?tool=paperclip&db=pubmed&retmode=json&term=crispr&retmax=5&retstart=0&sort=pub_date&datetype=pdat&mindate=2024%2F01%2F01&maxdate=2024%2F12%2F31`,
    );

    const summaries = await client.invoke("pubmed_get_article_summaries", { pmids: ["39000000"] });
    expect(summaries).toMatchObject({
      count: 1,
      articles: [{ pmid: "39000000", doi: "10.3390/ijms25136877", pmcId: "PMC11241234", url: "https://pubmed.ncbi.nlm.nih.gov/39000000/" }],
    });
    expect(calls[2]!.url).toBe(`${PUBMED_API_URL}/esummary.fcgi?tool=paperclip&db=pubmed&retmode=json&id=39000000`);

    const abstract = await client.invoke("pubmed_get_article_abstract", { pmid: "39000000" });
    expect(abstract).toEqual({
      pmid: "39000000",
      title: "Combined Proteomic & Metabolomic Analysis",
      abstract: "BACKGROUND: Test background text.\n\nRESULTS: Key findings here.",
      journal: "International journal of molecular sciences",
      pubDate: "2024 Jun 23",
      authors: ["Qin G", "Paperclip Consortium"],
      meshTerms: ["Proteomics"],
      doi: "10.3390/ijms25136877",
      pmcId: "PMC11241234",
      url: "https://pubmed.ncbi.nlm.nih.gov/39000000/",
    });
    expect(calls[3]!.url).toBe(`${PUBMED_API_URL}/efetch.fcgi?tool=paperclip&db=pubmed&retmode=xml&id=39000000`);

    const related = await client.invoke("pubmed_find_related_articles", {
      pmid: "39000000",
      linkname: "pubmed_pubmed_citedin",
      limit: 10,
    });
    expect(related).toEqual({
      pmid: "39000000",
      linkName: "pubmed_pubmed_citedin",
      count: 2,
      relatedPmids: ["40000001", "40000002"],
    });
    expect(calls[4]!.url).toBe(
      `${PUBMED_API_URL}/elink.fcgi?tool=paperclip&dbfrom=pubmed&db=pubmed&retmode=json&id=39000000&linkname=pubmed_pubmed_citedin`,
    );

    const info = await client.invoke("pubmed_get_database_info", {});
    expect(info).toMatchObject({ dbName: "pubmed", count: 41586109, fields: [{ name: "ALL" }] });
  });

  it("rejects invalid arguments and unknown keys on every tool", async () => {
    const request = vi.fn();
    const client = pubmedClient({}, request);
    const invalidCases: Array<[string, unknown]> = [
      ["pubmed_search_articles", { term: "" }],
      ["pubmed_search_articles", { term: "crispr", unknownKey: true }],
      ["pubmed_search_articles", { term: "crispr", mindate: "not-a-date" }],
      ["pubmed_get_article_summaries", { pmids: [] }],
      ["pubmed_get_article_summaries", { pmids: ["../etc/passwd"] }],
      ["pubmed_get_article_summaries", { pmids: ["39000000"], extra: 1 }],
      ["pubmed_get_article_abstract", { pmid: "abc" }],
      ["pubmed_get_article_abstract", { pmid: "39000000", extra: 1 }],
      ["pubmed_find_related_articles", { pmid: "39000000", linkname: "invalid_link" }],
      ["pubmed_find_related_articles", { pmid: "39000000", extra: 1 }],
      ["pubmed_get_database_info", { unexpected: true }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("pubmed_nonexistent", {})).rejects.toMatchObject({ status: 404 });
    expect(request).not.toHaveBeenCalled();
  });

  it("appends optional NCBI api_key and deeply redacts it from errors and responses", async () => {
    const secret = "ncbi_canary_secret_987654321";
    const request = vi.fn(async (url: string) => {
      expect(url).toContain(`api_key=${secret}`);
      return Response.json({ error: `Invalid api_key ${secret} on request` });
    });
    const client = pubmedClient({ Authorization: `Bearer ${secret}` }, request);
    await expect(client.probe()).rejects.toThrow(/\[REDACTED\]/);
    await expect(client.probe()).rejects.not.toThrow(new RegExp(secret));
  });

  it("fails closed with 502 on non-array malformed payloads, 4 MiB overflow, and aborts on AbortSignal", async () => {
    const badClient = pubmedClient({}, vi.fn(async () => Response.json({ esearchresult: { idlist: "not-an-array" } })));
    await expect(badClient.invoke("pubmed_search_articles", { term: "crispr" })).rejects.toMatchObject({ status: 502 });

    const bigBody = "a".repeat(4 * 1024 * 1024 + 64);
    const bigClient = pubmedClient({}, vi.fn(async () => new Response(bigBody, { status: 200 })));
    await expect(bigClient.invoke("pubmed_get_database_info", {})).rejects.toMatchObject({ status: 502 });

    const controller = new AbortController();
    controller.abort();
    const abortedClient = pubmedClient({}, vi.fn(), controller.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });

  it("ignores reference DOI/PMC IDs and preserves inline scientific XML markup without extra spaces", async () => {
    const xmlWithRefsAndMarkup = `<?xml version="1.0" ?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID>39000001</PMID>
      <Article>
        <Journal>
          <JournalIssue><PubDate><Year>2025</Year></PubDate></JournalIssue>
          <Title><i>Nature</i> Chemistry</Title>
        </Journal>
        <ArticleTitle>Catalytic CO<sub>2</sub> reduction by <i>Escherichia coli</i></ArticleTitle>
        <Abstract>
          <AbstractText>Measured CO<sub>2</sub> uptake at 10<sup>3</sup> ppm.</AbstractText>
        </Abstract>
      </Article>
    </MedlineCitation>
    <PubmedData>
      <ArticleIdList>
        <ArticleId IdType="pubmed">39000001</ArticleId>
      </ArticleIdList>
      <ReferenceList>
        <Reference>
          <ArticleIdList>
            <ArticleId IdType="doi">10.1000/cited-reference-doi</ArticleId>
            <ArticleId IdType="pmc">PMC9999999</ArticleId>
          </ArticleIdList>
        </Reference>
      </ReferenceList>
    </PubmedData>
  </PubmedArticle>
</PubmedArticleSet>`;
    const client = pubmedClient({}, vi.fn(async () => new Response(xmlWithRefsAndMarkup, { status: 200 })));
    const parsed = await client.invoke("pubmed_get_article_abstract", { pmid: "39000001" });
    expect(parsed).toMatchObject({
      pmid: "39000001",
      title: "Catalytic CO2 reduction by Escherichia coli",
      journal: "Nature Chemistry",
      abstract: "Measured CO2 uptake at 103 ppm.",
      doi: null,
      pmcId: null,
    });
  });
});
