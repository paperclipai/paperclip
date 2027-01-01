// @vitest-environment jsdom
import { act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RoutineEditDiffCard,
  RoutineEditNoticeCard,
} from "./RoutineEditDiffCard";
import {
  COALESCED_MULTI_EDIT,
  CODIE_INSTRUCTIONS_EDIT,
  DELETED_ROUTINE_NOTICE,
  SCHEDULE_AND_METADATA_EDIT,
  SUPERSEDED_EDIT,
} from "./fixtures";

vi.mock("@/lib/router", () => ({
  Link: ({
    to,
    children,
    ...props
  }: { to: string; children: ReactNode } & ComponentProps<"a">) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(ui: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(ui);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

function findButtonByText(el: HTMLElement, matcher: RegExp): HTMLButtonElement {
  const match = Array.from(el.querySelectorAll("button")).find((btn) =>
    matcher.test(btn.textContent ?? ""),
  );
  if (!match) throw new Error(`Button matching ${matcher} not found`);
  return match;
}

describe("RoutineEditDiffCard", () => {
  it("renders Codie instructions diff and toggles between Changes and Full diff", () => {
    const el = mount(<RoutineEditDiffCard data={CODIE_INSTRUCTIONS_EDIT} />);

    const card = el.querySelector("[data-testid='chat-routine-edit-diff']");
    expect(card?.textContent).toContain("Routine updated · rev 19 → 20");
    expect(card?.textContent).toContain("Hourly pull request follow-up");
    expect(card?.textContent).toContain("cryppadotta");

    const openLink = Array.from(el.querySelectorAll("a")).find((a) =>
      /Open routine/i.test(a.textContent ?? ""),
    );
    expect(openLink?.getAttribute("href")).toBe("/PAP/routines/rtn-hourly-pr-followup");

    act(() => {
      findButtonByText(el, /^Full diff$/).click();
    });
    expect(card?.textContent).toContain("## Merge gate");
  });

  it("renders structured field changes alongside instructions diff and runs inline undo confirmation", async () => {
    const onRestore = vi.fn();
    const el = mount(
      <RoutineEditDiffCard data={SCHEDULE_AND_METADATA_EDIT} onRestore={onRestore} />,
    );

    const fields = el.querySelector("[data-testid='routine-edit-field-changes']");
    expect(fields?.textContent).toContain("Weekdays at 9:00 AM PT");
    expect(fields?.textContent).toContain("GITHUB_TRIAGE_TOKEN");

    act(() => {
      findButtonByText(el, /Undo/i).click();
    });
    const confirm = el.querySelector("[data-testid='routine-edit-undo-confirm']");
    expect(confirm?.textContent).toContain("Restore revision 7 as revision 9?");
    expect(confirm?.textContent).toContain("GITHUB_TRIAGE_TOKEN");

    await act(async () => {
      findButtonByText(el, /Restore rev 7/i).click();
    });
    expect(onRestore).toHaveBeenCalledWith(7);
    expect(el.textContent).toContain("Restored rev 7 as rev 9");
  });

  it("shows coalesced edit count and hides Undo when superseded", () => {
    const el = mount(<RoutineEditDiffCard data={COALESCED_MULTI_EDIT} />);
    expect(el.textContent).toContain("3 edits");

    act(() => {
      root!.render(<RoutineEditDiffCard data={SUPERSEDED_EDIT} />);
    });
    expect(el.textContent).toContain("Superseded by rev 23");
    const undoBtn = Array.from(el.querySelectorAll("button")).find((btn) =>
      /Undo/i.test(btn.textContent ?? ""),
    );
    expect(undoBtn).toBeUndefined();
  });

  it("renders fallback notice when routine is deleted or inaccessible", () => {
    const el = mount(<RoutineEditNoticeCard notice={DELETED_ROUTINE_NOTICE} />);
    const notice = el.querySelector("[data-testid='chat-routine-edit-notice']");
    expect(notice?.textContent).toContain("Legacy staging smoke check");
    expect(notice?.textContent).toContain("no longer available");
  });
});
