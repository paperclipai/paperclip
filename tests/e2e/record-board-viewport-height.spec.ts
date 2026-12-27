import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

async function seedBoardDatabase(request: APIRequestContext, suffix: string) {
  const company = await json(
    await request.post("/api/companies", {
      data: { name: `Record Board Height ${suffix} ${Date.now()}` },
    }),
  );
  const base = `/api/companies/${company.id}`;

  await json(
    await request.post(`${base}/agents`, {
      data: {
        name: "Board layout test agent",
        adapterType: "process",
        adapterConfig: { command: "/usr/bin/false" },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      },
    }),
  );

  const db = await json(
    await request.post(`${base}/record-databases`, {
      data: {
        path: "dependabot-prs",
        name: "Dependabot PRs",
        columns: [
          {
            key: "status",
            name: "Status",
            kind: "select",
            config: {
              options: [
                { key: "triage", label: "Triage", tone: "neutral" },
                { key: "queued", label: "Queued", tone: "info" },
                { key: "review", label: "In Review", tone: "warning" },
                { key: "approved", label: "Approved", tone: "success" },
                { key: "merging", label: "Merging", tone: "accent" },
                { key: "done", label: "Done", tone: "muted" },
              ],
            },
          },
          { key: "package_name", name: "Package", kind: "text" },
        ],
      },
    }),
  );

  const boardView = await json(
    await request.post(`${base}/record-databases/${db.id}/views`, {
      data: {
        name: "Board",
        layout: "board",
        groupByColumn: "status",
      },
    }),
  );

  return { company, base, db, boardView };
}

test("records kanban board fills viewport height on desktop and mobile for sparse boards and grows naturally for tall columns", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);

  const { company, base, db, boardView } = await seedBoardDatabase(request, "layout");
  const experimental = await json(await request.get("/api/instance/settings/experimental"));
  await page.route("**/api/instance/settings/experimental", (route) =>
    route.fulfill({
      json: { ...experimental, enableRecords: true },
    }),
  );

  const boardUrl = `/${company.issuePrefix}/records/dependabot-prs?view=${boardView.id}`;

  // 1. Desktop sparse board (0 cards): columns and horizontal scroll container fill #main-content
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(boardUrl);
  await expect(page.locator('section[aria-label="Triage column"]')).toBeVisible();

  const desktopSparse = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>("#main-content")!;
    const scrollArea = main.querySelector<HTMLElement>(".overflow-x-auto")!;
    const lanes = Array.from(scrollArea.querySelectorAll<HTMLElement>('section[aria-label$=" column"]'));
    const mainStyle = getComputedStyle(main);
    const mainRect = main.getBoundingClientRect();
    const scrollRect = scrollArea.getBoundingClientRect();
    const laneRects = lanes.map((lane) => lane.getBoundingClientRect());
    const minLaneHeight = Math.min(...laneRects.map((rect) => rect.height));
    const maxLaneBottom = Math.max(...laneRects.map((rect) => rect.bottom));
    const bottomProbeX = Math.round(scrollRect.left + Math.min(120, scrollRect.width / 2));
    const bottomProbeY = Math.round(scrollRect.bottom - 24);
    const bottomHit = document.elementFromPoint(bottomProbeX, bottomProbeY);
    const bottomHitInsideScroller = bottomHit !== null && scrollArea.contains(bottomHit);

    return {
      mainInnerBottom: mainRect.bottom - parseFloat(mainStyle.paddingBottom),
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      scrollRect: {
        top: scrollRect.top,
        bottom: scrollRect.bottom,
        height: scrollRect.height,
        width: scrollRect.width,
      },
      scrollWidth: scrollArea.scrollWidth,
      scrollClientWidth: scrollArea.clientWidth,
      scrollHeight: scrollArea.scrollHeight,
      scrollClientHeight: scrollArea.clientHeight,
      laneCount: lanes.length,
      minLaneHeight,
      maxLaneBottom,
      bottomProbeX,
      bottomProbeY,
      bottomHitInsideScroller,
    };
  });

  expect(desktopSparse.laneCount).toBe(6);
  expect(desktopSparse.scrollWidth).toBeGreaterThan(desktopSparse.scrollClientWidth + 100);
  // Sparse board fills #main-content vertically without creating a vertical scrollbar on #main-content
  expect(desktopSparse.scrollRect.bottom).toBeGreaterThanOrEqual(desktopSparse.mainInnerBottom - 4);
  expect(desktopSparse.minLaneHeight).toBeGreaterThanOrEqual(desktopSparse.scrollRect.height - 20);
  expect(desktopSparse.minLaneHeight).toBeGreaterThan(500);
  expect(desktopSparse.mainScrollHeight).toBeLessThanOrEqual(desktopSparse.mainClientHeight + 2);
  expect(desktopSparse.bottomHitInsideScroller).toBe(true);

  // Horizontal wheel gesture near the bottom of the sparse column scrolls the board horizontally
  await page.mouse.move(desktopSparse.bottomProbeX, desktopSparse.bottomProbeY);
  await page.mouse.wheel(320, 0);
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const scrollArea = document.querySelector<HTMLElement>("#main-content .overflow-x-auto");
        return scrollArea?.scrollLeft ?? 0;
      }),
    )
    .toBeGreaterThan(50);

  // 2. Mobile sparse board (390x844): #main-content has auto height, so board must still fill viewport
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(boardUrl);
  await expect(page.locator('section[aria-label="Triage column"]')).toBeVisible();

  const mobileSparse = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>("#main-content")!;
    const scrollArea = main.querySelector<HTMLElement>(".overflow-x-auto")!;
    const lanes = Array.from(scrollArea.querySelectorAll<HTMLElement>('section[aria-label$=" column"]'));
    const scrollRect = scrollArea.getBoundingClientRect();
    const laneRects = lanes.map((lane) => lane.getBoundingClientRect());
    const minLaneHeight = Math.min(...laneRects.map((rect) => rect.height));
    const probeX = Math.round(scrollRect.left + Math.min(100, scrollRect.width / 2));
    const probeY = Math.round(Math.min(scrollRect.bottom - 24, window.innerHeight - 100));
    const hit = document.elementFromPoint(probeX, probeY);
    const hitInsideScroller = hit !== null && scrollArea.contains(hit);

    scrollArea.scrollLeft = 240;
    const scrolledLeft = scrollArea.scrollLeft;

    return {
      viewportHeight: window.innerHeight,
      scrollRect: {
        top: scrollRect.top,
        bottom: scrollRect.bottom,
        height: scrollRect.height,
      },
      minLaneHeight,
      hitInsideScroller,
      scrolledLeft,
      scrollWidth: scrollArea.scrollWidth,
      scrollClientWidth: scrollArea.clientWidth,
    };
  });

  expect(mobileSparse.scrollWidth).toBeGreaterThan(mobileSparse.scrollClientWidth + 100);
  // Columns must stretch down near the bottom of the mobile viewport rather than collapsing to header height
  expect(mobileSparse.minLaneHeight).toBeGreaterThan(400);
  expect(mobileSparse.scrollRect.bottom).toBeGreaterThanOrEqual(mobileSparse.viewportHeight - 120);
  expect(mobileSparse.hitInsideScroller).toBe(true);
  expect(mobileSparse.scrolledLeft).toBeGreaterThan(50);

  // 3. Tall column growth: adding many cards lets the board grow naturally without a nested vertical scrollbar
  for (let i = 1; i <= 24; i += 1) {
    await json(
      await request.post(`${base}/record-databases/${db.id}/records`, {
        data: {
          title: `Bump dependency #${i}`,
          properties: {
            status: "triage",
            package_name: `pkg-${i}`,
          },
        },
      }),
    );
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(boardUrl);
  await expect(page.getByText("Bump dependency #24")).toBeVisible();

  const desktopTall = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>("#main-content")!;
    const scrollArea = main.querySelector<HTMLElement>(".overflow-x-auto")!;
    return {
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      scrollerScrollHeight: scrollArea.scrollHeight,
      scrollerClientHeight: scrollArea.clientHeight,
      scrollerOverflowY: getComputedStyle(scrollArea).overflowY,
    };
  });

  expect(desktopTall.mainScrollHeight).toBeGreaterThan(desktopTall.mainClientHeight + 200);
  expect(desktopTall.scrollerClientHeight).toBeGreaterThan(desktopTall.mainClientHeight);
  // Horizontal scroll container should not trap vertical scroll in a nested scrollbar
  expect(desktopTall.scrollerScrollHeight).toBeLessThanOrEqual(desktopTall.scrollerClientHeight + 2);
});
