// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentTestResult } from "@paperclipai/shared";
import { RuntimeTestCard } from "./RuntimeTestCard";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const makeResult = (
  status: AdapterEnvironmentTestResult["status"],
  checks: AdapterEnvironmentTestResult["checks"],
  testedAt = "2026-12-08T19:00:00.000Z",
): AdapterEnvironmentTestResult => ({
  adapterType: "paperclip_runner",
  status,
  testedAt,
  checks,
});

describe("RuntimeTestCard", () => {
  it("renders amber warning chrome, warning icon styling, and auto-opens details on warn", () => {
    const result = makeResult("warn", [
      {
        code: "antigravity_remote_runtime_ready",
        level: "warn",
        message: "This cloud environment has the verified Google Antigravity runtime.",
        hint: "Google checks the API key and model on the first run.",
      },
    ]);

    flushSync(() => {
      root.render(
        <RuntimeTestCard
          state="warn"
          result={result}
          onTest={vi.fn()}
        />,
      );
    });

    const section = host.querySelector('section[aria-label="Runtime test"]')!;
    expect(section.className).toContain("border-(--status-task-todo)");
    expect(section.className).toContain("bg-(--status-task-todo)");

    const headerIconWrap = section.querySelector("span[aria-hidden='true']")!;
    expect(headerIconWrap.className).toContain("text-(--status-task-icon-todo)");
    expect(headerIconWrap.className).not.toContain("text-muted-foreground");

    const details = section.querySelector("details")!;
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("This cloud environment has the verified Google Antigravity runtime.");

    const checkIcon = details.querySelector("li svg")!;
    expect(checkIcon.getAttribute("class")).toContain("text-(--status-task-icon-todo)");
    expect(checkIcon.getAttribute("class")).not.toContain("text-destructive");
  });

  it("auto-opens details on fail with destructive chrome and keeps details collapsed on pass", () => {
    const failResult = makeResult("fail", [
      { code: "bad_key", level: "error", message: "API key rejected." },
    ]);

    flushSync(() => {
      root.render(
        <RuntimeTestCard
          state="fail"
          result={failResult}
          onTest={vi.fn()}
        />,
      );
    });

    const section = host.querySelector('section[aria-label="Runtime test"]')!;
    expect(section.className).toContain("border-destructive");
    expect(section.querySelector("details")!.open).toBe(true);
    expect(section.querySelector("li svg")!.getAttribute("class")).toContain("text-destructive");

    const passResult = makeResult(
      "pass",
      [{ code: "antigravity_metadata_verified", level: "info", message: "Verified." }],
      "2026-12-08T19:01:00.000Z",
    );

    flushSync(() => {
      root.render(
        <RuntimeTestCard
          state="pass"
          result={passResult}
          onTest={vi.fn()}
        />,
      );
    });

    expect(section.querySelector("details")!.open).toBe(false);
  });

  it("allows collapsing auto-opened warning details without snapping back open on rerender", () => {
    const result = makeResult("warn", [
      { code: "environment_agent_preparing", level: "warn", message: "Preparing computer." },
    ]);
    const onTest = vi.fn();

    flushSync(() => {
      root.render(<RuntimeTestCard state="warn" result={result} onTest={onTest} />);
    });

    const details = host.querySelector("details")!;
    expect(details.open).toBe(true);

    flushSync(() => {
      details.open = false;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(details.open).toBe(false);

    flushSync(() => {
      root.render(<RuntimeTestCard state="warn" result={result} onTest={onTest} disabled />);
    });
    expect(host.querySelector("details")!.open).toBe(false);
  });
});
