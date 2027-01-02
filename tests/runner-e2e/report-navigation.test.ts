import { describe, expect, it } from "vitest";
import { runnerMatrix } from "./catalog.js";
import { renderRunnerE2EDashboard } from "./dashboard.js";
import { buildRunnerCampaign, campaignHistoryRecord, emptyRunnerHistory, mergeRunnerHistory } from "./history.js";
import { renderRunnerHistoryIndex } from "./history-index.js";
import { renderReportShell, reportHistoryHref } from "./report-navigation.js";

describe("evaluation report navigation", () => {
  it("never gives global pages a campaign suite tree or campaign selector", () => {
    const campaign = buildRunnerCampaign({campaignId:"global-fixture",generatedAt:"2026-10-20T12:00:00Z",expected:[runnerMatrix[0]!.id],results:[]});
    const history = mergeRunnerHistory(null,campaignHistoryRecord(campaign,"https://reports.example.test/runner-e2e"));
    const page = renderRunnerHistoryIndex(history);
    const sidebar = page.slice(page.indexOf('<aside '), page.indexOf('</aside>'));
    expect(sidebar).toContain("Overview");
    expect(sidebar).toContain("Needs attention");
    expect(sidebar).toContain("Campaign history");
    expect(sidebar).toContain('aria-label="E2E suites"');
    expect(sidebar).toContain('data-index-suite-link="core-compatibility"');
    expect(page).not.toContain('aria-label="Campaign suites"');
    expect(page).not.toContain('data-nav-campaign aria-label="Campaign"');
  });

  it("lists cases once within selected suites while keeping every execution and missing result", () => {
    const first = runnerMatrix.find(row => row.suite.id === "everyday-workflows")!;
    const variants = runnerMatrix.filter(row => row.suite.id === first.suite.id && row.task.id === first.task.id);
    const page = renderRunnerE2EDashboard({
      title: "Selected campaign", generatedAt: "2026-10-20T12:00:00Z",
      expected: variants.map(row => row.id), catalog: runnerMatrix, entries: [],
    });
    const sidebar = page.slice(page.indexOf('<aside '), page.indexOf('</aside>'));
    expect(sidebar.match(/data-nav-case=/g)).toHaveLength(1);
    expect(sidebar.match(/data-nav-suite=/g)).toHaveLength(1);
    expect(sidebar).not.toContain('data-nav-suite="core-compatibility"');
    expect(page.match(/class="case case-missing"/g)).toHaveLength(variants.length);
    for(const row of variants) expect(page).toContain(`id="execution-${row.id}"`);
    expect(page).toContain('aria-label="Execution configurations"');
  });

  it("escapes campaign labels and derives the global history link from the actual report location", () => {
    const page = renderReportShell({campaignId:'<script>alert("x")</script>', catalog:[]});
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;script&gt;');
    const history = emptyRunnerHistory();
    history.campaigns = [{campaignId:"campaign-a",publicUrl:"/custom/reports/campaigns/campaign-a/"} as typeof history.campaigns[number]];
    expect(reportHistoryHref(history,"campaign-a")).toBe("/custom/reports/");
    expect(reportHistoryHref(undefined,"campaign-a",{})).toBe("https://history.example.test/runner-e2e/");
    history.campaigns[0]!.publicUrl = "https://pages.paperclip.ing/standalone-report/";
    expect(reportHistoryHref(history,"campaign-a",{})).toBe("https://history.example.test/runner-e2e/");
    expect(reportHistoryHref(undefined,"campaign-a",{ PAPERCLIP_EVALS_HISTORY_ORIGIN: "https://evals.example.test" }))
      .toBe("https://evals.example.test/runner-e2e/");
    expect(reportHistoryHref(undefined,"campaign-a",{ RUNNER_E2E_HISTORY_PUBLIC_BASE_URL: "https://cdn.example.test/" }))
      .toBe("https://cdn.example.test/runner-e2e/");
    expect(page).toContain('class="brand-lockup report-brand" href="https://pages.paperclip.ing/evals/"');
  });

  it("derives global history catalog links from retained URLs, explicit root, or relative root instead of example.test", () => {
    const campaign = buildRunnerCampaign({ campaignId: "global-fixture", generatedAt: "2026-10-20T12:00:00Z", expected: [runnerMatrix[0]!.id], results: [] });
    const history = mergeRunnerHistory(null, campaignHistoryRecord(campaign, "https://reports.example.test/runner-e2e"));

    const fromRetained = renderRunnerHistoryIndex(history, { env: {} });
    expect(fromRetained).toContain('href="https://reports.example.test/runner-e2e/campaigns/chat-catalog-overview-20261029-175400z/" data-nav-catalog');
    expect(fromRetained).not.toContain("history.example.test");

    const fromExplicit = renderRunnerHistoryIndex(emptyRunnerHistory(), { historyRoot: "https://cdn.example.test", env: {} });
    expect(fromExplicit).toContain('href="https://cdn.example.test/runner-e2e/campaigns/chat-catalog-overview-20261029-175400z/" data-nav-catalog');
    expect(fromExplicit).not.toContain("history.example.test");

    const fromEmpty = renderRunnerHistoryIndex(emptyRunnerHistory(), { env: {} });
    expect(fromEmpty).toContain('href="./campaigns/chat-catalog-overview-20261029-175400z/" data-nav-catalog');
    expect(fromEmpty).not.toContain("history.example.test");
  });
});
