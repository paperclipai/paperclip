import { expect, test, type APIResponse } from "@playwright/test";

test.use({ viewport: { width: 1440, height: 900 } });

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

test("referenced record tables on record pages scroll full-bleed without page overflow", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const company = await json(
    await request.post("/api/companies", {
      data: { name: `Record Relation Scroll ${Date.now()}` },
    }),
  );
  const base = `/api/companies/${company.id}`;
  const experimental = await json(await request.get("/api/instance/settings/experimental"));
  await page.route("**/api/instance/settings/experimental", (route) =>
    route.fulfill({
      json: { ...experimental, enableRecords: true },
    }),
  );
  await json(
    await request.post(`${base}/agents`, {
      data: {
        name: "Record scroll test agent",
        adapterType: "process",
        adapterConfig: { command: "/usr/bin/false" },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      },
    }),
  );

  const postsDb = await json(
    await request.post(`${base}/record-databases`, {
      data: {
        path: "campaign-posts",
        name: "Campaign Posts",
        columns: [
          { key: "channel", name: "Channel", kind: "text" },
          { key: "owner", name: "Owner", kind: "text" },
          { key: "audience", name: "Audience", kind: "text" },
          { key: "region", name: "Region", kind: "text" },
          { key: "schedule", name: "Schedule", kind: "text" },
          { key: "cta", name: "Call to Action", kind: "text" },
          { key: "campaign_note", name: "Campaign Notes", kind: "text" },
          { key: "tracking_url", name: "Tracking Summary", kind: "text" },
        ],
      },
    }),
  );

  const wavesDb = await json(
    await request.post(`${base}/record-databases`, {
      data: {
        path: "launch-waves",
        name: "Launch Waves",
        columns: [{ key: "phase", name: "Phase", kind: "text" }],
      },
    }),
  );

  const campaignsDb = await json(
    await request.post(`${base}/record-databases`, {
      data: {
        path: "campaigns",
        name: "Campaigns",
        columns: [
          { key: "summary", name: "Summary", kind: "text" },
          {
            key: "campaign_posts",
            name: "Campaign Posts",
            kind: "relation",
            relationTargetDatabaseId: postsDb.id,
          },
          {
            key: "launch_waves",
            name: "Launch Waves",
            kind: "relation",
            relationTargetDatabaseId: wavesDb.id,
          },
        ],
      },
    }),
  );

  const postRecord = await json(
    await request.post(`${base}/record-databases/${postsDb.id}/records`, {
      data: {
        title: "Launch Day Announcement Post",
        properties: {
          channel: "Newsletter and Social Distribution",
          owner: "Growth Marketing Operations",
          audience: "Enterprise Product Leaders",
          region: "North America and Western Europe",
          schedule: "Tuesday 09:00 UTC Primary Window",
          cta: "Start Interactive Walkthrough",
          campaign_note: "Coordinate press embargo lift with partner blog syndication",
          tracking_url: "utm_campaign=launch_q4_full_bleed_table_check",
        },
      },
    }),
  );

  const waveRecord = await json(
    await request.post(`${base}/record-databases/${wavesDb.id}/records`, {
      data: {
        title: "Wave 1",
        properties: {
          phase: "Initial",
        },
      },
    }),
  );

  const campaignRecord = await json(
    await request.post(`${base}/record-databases/${campaignsDb.id}/records`, {
      data: {
        title: "Q4 Product Launch",
        properties: {
          summary: "Coordinated launch across channels",
        },
      },
    }),
  );

  await json(
    await request.post(`${base}/records/${campaignRecord.id}/relations`, {
      data: {
        column: "campaign_posts",
        targetRecords: [postRecord.id],
      },
    }),
  );

  await json(
    await request.post(`${base}/records/${campaignRecord.id}/relations`, {
      data: {
        column: "launch_waves",
        targetRecords: [waveRecord.id],
      },
    }),
  );

  await page.goto(`/${company.issuePrefix}/records/item/${campaignRecord.id}`);

  const relatedSection = page.locator('section[aria-label="Related records"]');
  await expect(relatedSection.getByText("Launch Day Announcement Post")).toBeVisible();
  await expect(relatedSection.getByText("Wave 1")).toBeVisible();
  for (const header of [
    "Channel",
    "Owner",
    "Audience",
    "Region",
    "Schedule",
    "Call to Action",
    "Campaign Notes",
    "Tracking Summary",
    "Phase",
  ]) {
    await expect(relatedSection.getByRole("columnheader", { name: header })).toBeVisible();
  }
  await expect(
    relatedSection.getByText("utm_campaign=launch_q4_full_bleed_table_check"),
  ).toBeVisible();
  await expect(relatedSection.getByText("Initial")).toBeVisible();

  const measureLayout = async () =>
    page.evaluate(() => {
      const main = document.querySelector<HTMLElement>("#main-content")!;
      const properties = document.querySelector<HTMLElement>('section[aria-label="Record properties"]')!;
      const tables = Array.from(
        document.querySelectorAll<HTMLTableElement>('section[aria-label="Related records"] table'),
      );
      const wideTable = tables.find((node) => node.textContent?.includes("Launch Day Announcement Post"))!;
      const narrowTable = tables.find((node) => node.textContent?.includes("Wave 1"))!;
      const wideScroller = wideTable.closest<HTMLElement>(".overflow-x-auto")!;
      const narrowScroller = narrowTable.closest<HTMLElement>(".overflow-x-auto")!;

      const readOverflow = () => ({
        docScrollWidth: document.documentElement.scrollWidth,
        docClientWidth: document.documentElement.clientWidth,
        mainScrollWidth: main.scrollWidth,
        mainClientWidth: main.clientWidth,
      });

      wideScroller.scrollLeft = 0;
      const mainRect = main.getBoundingClientRect();
      const propertiesRect = properties.getBoundingClientRect();
      const wideScrollerRect = wideScroller.getBoundingClientRect();
      const narrowScrollerRect = narrowScroller.getBoundingClientRect();
      const wideTableAtRest = wideTable.getBoundingClientRect();
      const narrowTableAtRest = narrowTable.getBoundingClientRect();
      const overflowAtRest = readOverflow();

      wideScroller.scrollLeft = 260;
      const midScrollLeft = wideScroller.scrollLeft;
      const wideTableMid = wideTable.getBoundingClientRect();
      const overflowMid = readOverflow();

      wideScroller.scrollLeft = wideScroller.scrollWidth;
      const endScrollLeft = wideScroller.scrollLeft;
      const wideTableEnd = wideTable.getBoundingClientRect();
      const overflowEnd = readOverflow();

      return {
        mainRect: { left: mainRect.left, right: mainRect.left + main.clientWidth },
        propertiesRect: { left: propertiesRect.left, right: propertiesRect.right },
        wideScrollerRect: { left: wideScrollerRect.left, right: wideScrollerRect.right },
        narrowScrollerRect: { left: narrowScrollerRect.left, right: narrowScrollerRect.right },
        wideScrollableDelta: wideScroller.scrollWidth - wideScroller.clientWidth,
        narrowScrollableDelta: narrowScroller.scrollWidth - narrowScroller.clientWidth,
        wideTableAtRest: { left: wideTableAtRest.left, right: wideTableAtRest.right },
        narrowTableAtRest: { left: narrowTableAtRest.left, right: narrowTableAtRest.right },
        midScrollLeft,
        wideTableMid: { left: wideTableMid.left, right: wideTableMid.right },
        endScrollLeft,
        wideTableEnd: { left: wideTableEnd.left, right: wideTableEnd.right },
        overflowAtRest,
        overflowMid,
        overflowEnd,
      };
    });

  const metrics = await measureLayout();

  expect(metrics.overflowAtRest.docScrollWidth).toBe(metrics.overflowAtRest.docClientWidth);
  expect(metrics.overflowAtRest.mainScrollWidth).toBeLessThanOrEqual(metrics.overflowAtRest.mainClientWidth + 1);
  expect(metrics.overflowMid.docScrollWidth).toBe(metrics.overflowMid.docClientWidth);
  expect(metrics.overflowMid.mainScrollWidth).toBeLessThanOrEqual(metrics.overflowMid.mainClientWidth + 1);
  expect(metrics.overflowEnd.docScrollWidth).toBe(metrics.overflowEnd.docClientWidth);
  expect(metrics.overflowEnd.mainScrollWidth).toBeLessThanOrEqual(metrics.overflowEnd.mainClientWidth + 1);

  expect(Math.abs(metrics.wideScrollerRect.left - metrics.mainRect.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(metrics.wideScrollerRect.right - metrics.mainRect.right)).toBeLessThanOrEqual(2);
  expect(Math.abs(metrics.narrowScrollerRect.left - metrics.mainRect.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(metrics.narrowScrollerRect.right - metrics.mainRect.right)).toBeLessThanOrEqual(2);

  expect(metrics.wideScrollableDelta).toBeGreaterThan(100);
  expect(Math.abs(metrics.wideTableAtRest.left - metrics.propertiesRect.left)).toBeLessThanOrEqual(2);
  expect(metrics.wideTableAtRest.right).toBeGreaterThan(metrics.propertiesRect.right + 50);

  expect(metrics.narrowScrollableDelta).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.narrowTableAtRest.left - metrics.propertiesRect.left)).toBeLessThanOrEqual(2);
  expect(metrics.narrowTableAtRest.right).toBeLessThanOrEqual(metrics.propertiesRect.right + 2);

  expect(metrics.midScrollLeft).toBeGreaterThan(200);
  expect(metrics.wideTableMid.left).toBeLessThan(metrics.propertiesRect.left - 100);

  expect(metrics.endScrollLeft).toBeGreaterThan(metrics.midScrollLeft);
  expect(Math.abs(metrics.wideTableEnd.right - metrics.propertiesRect.right)).toBeLessThanOrEqual(2);

  await page.setViewportSize({ width: 640, height: 900 });
  const mobileMetrics = await measureLayout();

  expect(mobileMetrics.overflowAtRest.docScrollWidth).toBe(mobileMetrics.overflowAtRest.docClientWidth);
  expect(mobileMetrics.overflowAtRest.mainScrollWidth).toBeLessThanOrEqual(mobileMetrics.overflowAtRest.mainClientWidth + 1);
  expect(mobileMetrics.overflowMid.docScrollWidth).toBe(mobileMetrics.overflowMid.docClientWidth);
  expect(mobileMetrics.overflowEnd.docScrollWidth).toBe(mobileMetrics.overflowEnd.docClientWidth);
  expect(Math.abs(mobileMetrics.wideScrollerRect.left - mobileMetrics.mainRect.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(mobileMetrics.wideScrollerRect.right - mobileMetrics.mainRect.right)).toBeLessThanOrEqual(2);
  expect(Math.abs(mobileMetrics.wideTableAtRest.left - mobileMetrics.propertiesRect.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(mobileMetrics.wideTableEnd.right - mobileMetrics.propertiesRect.right)).toBeLessThanOrEqual(2);
});
