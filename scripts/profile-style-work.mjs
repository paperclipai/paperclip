// Local diagnostic. See rules/ui-style-cost.mdc for the procedure and limits.
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const css = readFileSync(process.argv[2], "utf8");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  console.log(browser.version());
  for (const state of [
    "desktop",
    "mobile",
    "keyboard",
    "classic",
    "scrub",
    "agents",
    "org",
    "empty",
  ]) {
    const page = await browser.newPage({
      viewport: {
        width: ["desktop", "classic"].includes(state) ? 1280 : 390,
        height: 800,
      },
    });
    const cdp = await page.context().newCDPSession(page);
    const chat = ["desktop", "mobile", "keyboard", "scrub"].includes(state);
    const surface =
      {
        agents: 'class="agents-surface"',
        org: 'class="agents-surface agents-org-surface"',
        empty: 'class="empty-state-page"',
        classic: "data-classic-task-shell",
      }[state] ?? "data-task-chat-shell";
    await page.setContent(`
      <div id="root">
        <div class="paperclip-app-shell"
          ${chat ? "data-layout-chat" : ""}
          ${["org", "classic", "scrub"].includes(state) ? "data-layout-" + state : ""}
          data-mobile="${!["desktop", "classic"].includes(state)}"
          data-keyboard-open="${["keyboard", "classic"].includes(state)}">
          <div class="app-main-row">
            <aside id="icons"></aside>
            <div class="app-content-column">
              <header class="app-breadcrumb"></header>
              <div class="app-content-row">
                <main id="main-content" data-mobile-nav="hidden">
                  <section ${surface}>
                    <div data-testid="task-chat-thread" data-takeover-scroll-scrub="${state === "scrub"}">
                      <div id="rows"></div>
                      <div id="stream"></div>
                      <div id="draft" contenteditable>x</div>
                    </div>
                  </section>
                </main>
              </div>
            </div>
          </div>
        </div>
      </div>`);
    await page.addStyleTag({ content: css });
    await page.addStyleTag({
      content: ".probe-control #rows span { font-style: italic }",
    });
    const events = [];
    cdp.on("Tracing.dataCollected", (e) => events.push(...e.value));
    await cdp.send("Tracing.start", {
      categories: "devtools.timeline,blink.user_timing",
      transferMode: "ReportEvents",
    });
    await page.evaluate(() => {
      const icons = document.querySelector("#icons"),
        stream = document.querySelector("#stream"),
        draft = document.querySelector("#draft");
      for (const size of [10, 1250]) {
        document.querySelector("#rows").innerHTML =
          "<p><span>text</span></p>".repeat(size);
        document.body.offsetHeight;
        const actions = {
          sidebar: () =>
            (icons.innerHTML =
              '<span class="sidebar-connect-apps-glyph sidebar-connect-apps-glyph-in"><img alt=""></span>'.repeat(
                3,
              )),
          comment: () => (stream.innerHTML = "<p><span>update</span></p>"),
          text: () => draft.firstChild.appendData("a"),
          local: () => draft.classList.toggle("font-bold"),
          control: () => document.body.classList.toggle("probe-control"),
        };
        for (const [name, action] of Object.entries(actions)) {
          for (let i = 0; i < 12; i++) {
            if (i === 2) performance.mark("probe-" + size + "-" + name);
            action();
            document.body.offsetHeight;
          }
          performance.mark("probe-end");
        }
      }
    });
    await new Promise((resolve, reject) => {
      cdp.once("Tracing.tracingComplete", resolve);
      cdp.send("Tracing.end").catch(reject);
    });
    const samples = {};
    let key;
    for (const event of events.sort((a, b) => a.ts - b.ts)) {
      if (event.name.startsWith("probe-")) {
        key = event.name === "probe-end" ? null : event.name.slice(6);
        if (key) samples[key] = [];
      } else if (key && event.name === "UpdateLayoutTree") {
        assert(Number.isFinite(event.args.elementCount));
        samples[key].push(event.args.elementCount);
      }
    }
    // A missing trace must never pass as a cheap update. Text edits can skip style entirely.
    for (const size of [10, 1250]) {
      assert.equal(
        samples[size + "-sidebar"]?.length,
        10,
        "Check tracing and layout flushes",
      );
      assert.equal(
        samples[size + "-comment"]?.length,
        10,
        "Check tracing and layout flushes",
      );
    }
    for (const name of ["sidebar", "comment", "text", "local", "control"]) {
      const peak = (values) => Math.max(0, ...values);
      const small = peak(samples["10-" + name]);
      const large = peak(samples["1250-" + name]);
      if (name === "control") {
        assert(large - small >= 1200, "Trace missed a known wide style change");
        continue;
      }
      console.log(state, name, small, large);
      // Flag growth affecting at least 10% of the extra 2,480 unrelated elements.
      // This is a prompt to investigate the trace, not a latency target.
      if (large - small >= 248) {
        console.error("Inspect style growth", state, name);
        process.exitCode = 1;
      }
    }
    await page.close();
  }
} finally {
  await browser.close();
}
