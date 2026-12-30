import { bindTaskViewport } from "@/hooks/task-viewport";
import type { CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { MobileBottomNav } from "@/components/MobileBottomNav";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { useMobileNavVisibility } from "@/hooks/useMobileNavVisibility";
import { useMobileVisualViewport } from "@/hooks/useMobileVisualViewport";

const paragraphs = (count: number, topic: string) =>
  Array.from({ length: count }, (_, index) =>
    `${topic} ${index + 1}: I checked this section against the spec, noted the differences, and recorded what still needs a decision.`,
  ).join("\n\n");

const items = [
  { id: "ask-1", kind: "message" as const, author: "human" as const, text: "Audit the onboarding flow and tell me what is slowing people down." },
  { id: "reply-1", kind: "message" as const, author: "agent" as const, authorName: "Researcher", text: paragraphs(10, "Finding") },
  { id: "ask-2", kind: "message" as const, author: "human" as const, text: "Which of these should we fix first?" },
  { id: "reply-2", kind: "message" as const, author: "agent" as const, authorName: "Researcher", text: paragraphs(8, "Priority") },
  { id: "ask-3", kind: "message" as const, author: "human" as const, text: "Great — draft the plan for the top three." },
  { id: "reply-3", kind: "message" as const, author: "agent" as const, authorName: "Researcher", text: paragraphs(6, "Step") },
];

/**
 * The production mobile task page frame: the Layout's main column publishes
 * the auto-hiding chrome state exactly as `Layout.tsx` does, and the real
 * thread scroller, composer dock, and bottom navigation respond to it.
 */
function MobileChromeAutoHide() {
  const viewportRef = useMobileVisualViewport(true);
  const navVisible = useMobileNavVisibility(true, "/ONB/issues/ONB-12");
  return <div ref={viewportRef} data-mobile="true" className="paperclip-app-shell min-h-dvh overflow-x-clip bg-background text-foreground">
    <div className="app-main-row min-h-0 flex-1 w-full">
      <div className="app-content-column flex w-full min-w-0 flex-col">
        <header className="app-breadcrumb sticky top-0 z-20 flex h-12 shrink-0 items-center bg-background/95 px-4 text-sm font-medium backdrop-blur">
          ONB-12 · Onboarding audit
        </header>
        <div className="app-content-row block">
          <main
            id="main-content"
            data-mobile-nav={navVisible ? "visible" : "hidden"}
            style={{
              "--tc-composer-bottom": navVisible ? "var(--tc-composer-visible-nav-offset)" : "var(--tc-composer-hidden-nav-offset)",
              "--mobile-nav-motion-duration": navVisible ? "var(--motion-mobile-nav-enter)" : "var(--motion-mobile-nav-exit)",
              "--mobile-nav-motion-ease": navVisible ? "var(--motion-ease-out-expo)" : "var(--motion-ease-standard)",
            } as CSSProperties}
            className="flex-1 overflow-visible p-4 pb-(--tc-composer-visible-nav-offset) outline-none"
          >
            <div ref={bindTaskViewport} data-task-chat-shell="" className="-mx-4 flex h-full min-h-0 w-full flex-1 flex-col">
              <div data-testid="task-chat-thread" className="relative flex min-h-0 flex-1 flex-col">
                <TaskChatThreadView items={items} />
                <TaskChatComposerDock mobile streamlined={false}>
                  <TaskChatComposer mobile workMode="standard" onAdd={async () => {}} />
                </TaskChatComposerDock>
              </div>
            </div>
          </main>
        </div>
      </div>
    </div>
    <MobileBottomNav visible={navVisible} />
  </div>;
}

function scroller(canvasElement: HTMLElement) {
  const element = canvasElement.ownerDocument.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]');
  if (!element) throw new Error("Task thread scroller is missing");
  return element;
}

/** Scroll in small steps, like a finger drag, so the tracker sees deliberate movement. */
async function dragThread(element: HTMLElement, by: number) {
  const step = Math.sign(by) * 8;
  for (let moved = 0; Math.abs(moved) < Math.abs(by); moved += step) {
    element.scrollTop += step;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

const chromeState = (canvasElement: HTMLElement) => {
  const doc = canvasElement.ownerDocument;
  return {
    nav: doc.querySelector(".mobile-bottom-nav")?.getAttribute("data-visible"),
    main: doc.getElementById("main-content")?.getAttribute("data-mobile-nav"),
    dockVisibility: getComputedStyle(doc.querySelector('[data-testid="task-chat-composer-dock"]')!).visibility,
  };
};

async function settleAtLatest(canvasElement: HTMLElement) {
  const element = scroller(canvasElement);
  await waitFor(() => expect(element.scrollHeight).toBeGreaterThan(element.clientHeight * 2));
  element.scrollTop = element.scrollHeight;
  await new Promise((resolve) => requestAnimationFrame(resolve));
  return element;
}

const meta = {
  id: "task-chat-mobile-chrome-autohide",
  title: "Tasks and conversations/Task creation and lifecycle/Task chat/Mobile chrome auto-hide",
  component: MobileChromeAutoHide,
  parameters: {
    layout: "fullscreen",
    docs: { description: { component: "On a phone, the task page rests at the latest message with the composer and bottom navigation on screen. Drag back through the conversation and both slide away so the thread uses the full height. Scrolling down mid-thread keeps them hidden so they never rise over the text; reaching the latest message brings both back cleanly below the text. Typing with the keyboard open never hides the composer. Reduced motion switches instantly." } },
    paperclip: {
      "capabilities": [
        "tasks/discussion",
      ],
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Uses the production task viewport binding. Production thread scroller, composer dock, bottom navigation, and useMobileNavVisibility in the Layout's mobile task-page frame. Static fixture messages; no agent or provider calls. Physical iPhone touch acceptance is still required.",
    },
  },
  globals: { theme: "light", viewport: { value: "mobile", isRotated: false } },
} satisfies Meta<typeof MobileChromeAutoHide>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Interactive: start at the latest message and drag the thread yourself. */
export const Interactive: Story = {
  name: "01 · Drag the thread",
  play: async ({ canvasElement }) => {
    await settleAtLatest(canvasElement);
    await waitFor(() => expect(chromeState(canvasElement).main).toBe("visible"));
  },
};

/** Reading back through the thread tucks the composer and navigation away without resizing the scroller. */
export const ReadingBack: Story = {
  name: "02 · Reading back hides composer and nav",
  play: async ({ canvasElement }) => {
    const element = await settleAtLatest(canvasElement);
    const heightBefore = element.clientHeight;
    const scrollHeightBefore = element.scrollHeight;
    await dragThread(element, -480);
    await waitFor(() => {
      const state = chromeState(canvasElement);
      expect(state.main).toBe("hidden");
      expect(state.nav).toBe("false");
      expect(state.dockVisibility).toBe("hidden");
    });
    expect(element.clientHeight).toBe(heightBefore);
    expect(element.scrollHeight).toBe(scrollHeightBefore);
  },
};

/** Scrolling down mid-thread keeps both bars hidden over text; reaching the latest message brings them back without jumping. */
export const HeadingBack: Story = {
  name: "03 · Reaching latest restores them without covering text",
  play: async ({ canvasElement }) => {
    const element = await settleAtLatest(canvasElement);
    const heightBefore = element.clientHeight;
    await dragThread(element, -480);
    await waitFor(() => expect(chromeState(canvasElement).main).toBe("hidden"));
    const scrollTopBeforeMidScroll = element.scrollTop;
    // Scrolling down mid-thread must not bring the bottom chrome back over text.
    await dragThread(element, 80);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(chromeState(canvasElement).main).toBe("hidden");
    expect(element.clientHeight).toBe(heightBefore);
    expect(Math.abs(element.scrollTop - (scrollTopBeforeMidScroll + 80))).toBeLessThanOrEqual(2);

    // Reaching the latest message restores both bars cleanly in the reserved bottom space.
    element.scrollTop = element.scrollHeight;
    await waitFor(() => {
      const state = chromeState(canvasElement);
      expect(state.main).toBe("visible");
      expect(state.nav).toBe("true");
      expect(state.dockVisibility).toBe("visible");
    });
    expect(element.clientHeight).toBe(heightBefore);
  },
};
