// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerFileDropTarget } from "./ComposerFileDropTarget";
import {
  COMPOSER_DROP_PANE_ATTRIBUTE,
  FILE_DROP_TARGET_ATTRIBUTE,
} from "../../lib/file-drop-target";
import { SidePanelFrame } from "../side-panel/SidePanelFrame";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createFileDragEvent(
  type: "dragenter" | "dragover" | "dragleave" | "drop",
  options: {
    files?: File[];
    relatedTarget?: EventTarget | null;
    types?: string[];
  } = {},
): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  const files = options.files ?? [new File(["hello"], "example.png", { type: "image/png" })];
  const types = options.types ?? ["Files"];
  Object.defineProperty(event, "dataTransfer", {
    configurable: true,
    value: {
      types,
      files,
      dropEffect: "none",
    },
  });
  if ("relatedTarget" in options) {
    Object.defineProperty(event, "relatedTarget", {
      configurable: true,
      value: options.relatedTarget,
    });
  }
  return event;
}

describe("ComposerFileDropTarget", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it("scopes the overlay and file drop to the active pane in a split-pane layout", () => {
    const leftOnFiles = vi.fn();
    const rightOnFiles = vi.fn();
    const leftFile = new File(["left"], "left.png", { type: "image/png" });
    const rightFile = new File(["right"], "right.png", { type: "image/png" });

    root = createRoot(container);
    act(() => {
      root!.render(
        <div className="flex">
          <div data-testid="sidebar">Sidebar</div>
          <div data-testid="left-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="left-child">Left chat</div>
            <ComposerFileDropTarget enabled onFiles={leftOnFiles} />
          </div>
          <section data-testid="right-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="right-child">Right task</div>
            <ComposerFileDropTarget enabled onFiles={rightOnFiles} />
          </section>
        </div>,
      );
    });

    const leftPane = container.querySelector<HTMLElement>('[data-testid="left-pane"]')!;
    const leftChild = container.querySelector<HTMLElement>('[data-testid="left-child"]')!;
    const rightPane = container.querySelector<HTMLElement>('[data-testid="right-pane"]')!;
    const rightChild = container.querySelector<HTMLElement>('[data-testid="right-child"]')!;

    // Drag over left pane -> overlay appears ONLY inside left pane (absolute, not fixed)
    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("dragenter"));
    });

    const overlaysAfterLeftEnter = document.querySelectorAll('[data-testid="composer-file-drop-overlay"]');
    expect(overlaysAfterLeftEnter).toHaveLength(1);
    expect(leftPane.contains(overlaysAfterLeftEnter[0]!)).toBe(true);
    expect(rightPane.contains(overlaysAfterLeftEnter[0]!)).toBe(false);
    expect(overlaysAfterLeftEnter[0]!.className).toContain("absolute");
    expect(overlaysAfterLeftEnter[0]!.className).not.toContain("fixed");

    // Drop on left pane -> attaches ONLY to left composer and clears overlay
    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("drop", { files: [leftFile] }));
    });

    expect(leftOnFiles).toHaveBeenCalledTimes(1);
    expect(leftOnFiles).toHaveBeenCalledWith([leftFile]);
    expect(rightOnFiles).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);

    // Drag over right pane -> overlay appears ONLY inside right pane
    act(() => {
      rightChild.dispatchEvent(createFileDragEvent("dragenter"));
    });

    const overlaysAfterRightEnter = document.querySelectorAll('[data-testid="composer-file-drop-overlay"]');
    expect(overlaysAfterRightEnter).toHaveLength(1);
    expect(rightPane.contains(overlaysAfterRightEnter[0]!)).toBe(true);
    expect(leftPane.contains(overlaysAfterRightEnter[0]!)).toBe(false);

    // Drop on right pane -> attaches ONLY to right composer
    act(() => {
      rightChild.dispatchEvent(createFileDragEvent("drop", { files: [rightFile] }));
    });

    expect(rightOnFiles).toHaveBeenCalledTimes(1);
    expect(rightOnFiles).toHaveBeenCalledWith([rightFile]);
    expect(leftOnFiles).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);
  });

  it("smoothly switches the active overlay when dragging between left and right panes without stuck state", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <div className="flex">
          <div data-testid="sidebar">Sidebar</div>
          <div data-testid="left-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="left-child">Left chat</div>
            <ComposerFileDropTarget enabled onFiles={vi.fn()} />
          </div>
          <section data-testid="right-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="right-child">Right task</div>
            <ComposerFileDropTarget enabled onFiles={vi.fn()} />
          </section>
        </div>,
      );
    });

    const sidebar = container.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
    const leftPane = container.querySelector<HTMLElement>('[data-testid="left-pane"]')!;
    const leftChild = container.querySelector<HTMLElement>('[data-testid="left-child"]')!;
    const rightPane = container.querySelector<HTMLElement>('[data-testid="right-pane"]')!;
    const rightChild = container.querySelector<HTMLElement>('[data-testid="right-child"]')!;

    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("dragenter"));
    });
    expect(leftPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();

    // Move directly from left pane to right pane
    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("dragleave", { relatedTarget: rightChild }));
      rightChild.dispatchEvent(createFileDragEvent("dragenter", { relatedTarget: leftChild }));
    });

    expect(leftPane.querySelector('[data-testid="composer-file-drop-overlay"]')).toBeNull();
    expect(rightPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(1);

    // Move from right pane to sidebar (non-drop area)
    act(() => {
      rightChild.dispatchEvent(createFileDragEvent("dragleave", { relatedTarget: sidebar }));
      sidebar.dispatchEvent(createFileDragEvent("dragenter", { relatedTarget: rightChild }));
    });

    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);

    // Reverse browser event order: dragenter on target pane fires before dragleave on previous pane
    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("dragenter"));
    });
    expect(leftPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();

    act(() => {
      rightChild.dispatchEvent(createFileDragEvent("dragenter", { relatedTarget: leftChild }));
      leftChild.dispatchEvent(createFileDragEvent("dragleave", { relatedTarget: rightChild }));
    });
    expect(leftPane.querySelector('[data-testid="composer-file-drop-overlay"]')).toBeNull();
    expect(rightPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(1);
  });

  it("scopes the overlay to SidePanelFrame and the main pane in a real split-pane shell", () => {
    const leftOnFiles = vi.fn();
    const rightOnFiles = vi.fn();
    const file = new File(["panel"], "panel.png", { type: "image/png" });

    root = createRoot(container);
    act(() => {
      root!.render(
        <div className="flex">
          <div data-testid="left-pane" {...{ [COMPOSER_DROP_PANE_ATTRIBUTE]: "" }} className="relative">
            <div data-testid="left-chat">Chat</div>
            <ComposerFileDropTarget enabled onFiles={leftOnFiles} />
          </div>
          <SidePanelFrame label="Task panel" contentMode="full-bleed">
            <div data-testid="right-task">Right task</div>
            <ComposerFileDropTarget enabled onFiles={rightOnFiles} />
          </SidePanelFrame>
        </div>,
      );
    });

    const rightPanel = container.querySelector<HTMLElement>('section[aria-label="Task panel"]')!;
    const rightTask = container.querySelector<HTMLElement>('[data-testid="right-task"]')!;

    expect(rightPanel.hasAttribute(COMPOSER_DROP_PANE_ATTRIBUTE)).toBe(true);

    act(() => {
      rightTask.dispatchEvent(createFileDragEvent("dragenter"));
    });
    const overlay = rightPanel.querySelector('[data-testid="composer-file-drop-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.className).toContain("absolute");
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(1);

    act(() => {
      rightTask.dispatchEvent(createFileDragEvent("drop", { files: [file] }));
    });
    expect(rightOnFiles).toHaveBeenCalledWith([file]);
    expect(leftOnFiles).not.toHaveBeenCalled();
  });

  it("does not show an overlay or hijack drops when dragging over a right pane without an active composer", () => {
    const leftOnFiles = vi.fn();
    const hiddenRightOnFiles = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <div className="flex">
          <div data-testid="left-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="left-child">Left chat</div>
            <ComposerFileDropTarget enabled onFiles={leftOnFiles} />
          </div>
          <section data-testid="right-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="tasks-list-tab">Tasks list (no composer)</div>
            <div hidden aria-hidden="true">
              <ComposerFileDropTarget enabled onFiles={hiddenRightOnFiles} />
            </div>
          </section>
        </div>,
      );
    });

    const leftChild = container.querySelector<HTMLElement>('[data-testid="left-child"]')!;
    const tasksListTab = container.querySelector<HTMLElement>('[data-testid="tasks-list-tab"]')!;

    // Drag over non-composer right pane -> no overlay anywhere
    act(() => {
      tasksListTab.dispatchEvent(createFileDragEvent("dragenter"));
      tasksListTab.dispatchEvent(createFileDragEvent("dragover"));
    });
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);

    // Drop on non-composer right pane -> does NOT hijack into left composer
    act(() => {
      tasksListTab.dispatchEvent(createFileDragEvent("drop"));
    });
    expect(leftOnFiles).not.toHaveBeenCalled();
    expect(hiddenRightOnFiles).not.toHaveBeenCalled();

    // Drag into left pane then move into non-composer right pane -> clears left overlay even without relatedTarget
    act(() => {
      leftChild.dispatchEvent(createFileDragEvent("dragenter"));
    });
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(1);

    act(() => {
      tasksListTab.dispatchEvent(createFileDragEvent("dragenter"));
    });
    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);
  });

  it("handles nested child dragenter/dragleave without flicker and clears on dragend or blur", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <div data-testid="main-pane" data-composer-drop-pane="" className="relative">
          <div data-testid="child-a">
            <div data-testid="child-b">Nested</div>
          </div>
          <ComposerFileDropTarget enabled onFiles={vi.fn()} />
        </div>,
      );
    });

    const mainPane = container.querySelector<HTMLElement>('[data-testid="main-pane"]')!;
    const childA = container.querySelector<HTMLElement>('[data-testid="child-a"]')!;
    const childB = container.querySelector<HTMLElement>('[data-testid="child-b"]')!;

    act(() => {
      childA.dispatchEvent(createFileDragEvent("dragenter"));
      childB.dispatchEvent(createFileDragEvent("dragenter", { relatedTarget: childA }));
      childA.dispatchEvent(createFileDragEvent("dragleave", { relatedTarget: childB }));
    });

    // Still inside pane -> overlay remains visible
    expect(mainPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();

    // Leaving the last child with null relatedTarget (leaving window) clears overlay
    act(() => {
      childB.dispatchEvent(createFileDragEvent("dragleave", { relatedTarget: null }));
    });
    expect(mainPane.querySelector('[data-testid="composer-file-drop-overlay"]')).toBeNull();

    // Re-enter and clear via window dragend
    act(() => {
      childA.dispatchEvent(createFileDragEvent("dragenter"));
    });
    expect(mainPane.querySelector('[data-testid="composer-file-drop-overlay"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event("dragend"));
    });
    expect(mainPane.querySelector('[data-testid="composer-file-drop-overlay"]')).toBeNull();
  });

  it("yields to explicit data-file-drop-target surfaces inside the pane", () => {
    const onFiles = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <div data-testid="main-pane" data-composer-drop-pane="" className="relative">
          <div data-testid="explicit-drop" {...{ [FILE_DROP_TARGET_ATTRIBUTE]: "" }}>
            Explicit target
          </div>
          <ComposerFileDropTarget enabled onFiles={onFiles} />
        </div>,
      );
    });

    const explicitDrop = container.querySelector<HTMLElement>('[data-testid="explicit-drop"]')!;
    act(() => {
      explicitDrop.dispatchEvent(createFileDragEvent("dragenter"));
      explicitDrop.dispatchEvent(createFileDragEvent("drop"));
    });

    expect(document.querySelectorAll('[data-testid="composer-file-drop-overlay"]')).toHaveLength(0);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("gives priority to a modal dialog composer over panes behind it", () => {
    const paneOnFiles = vi.fn();
    const dialogOnFiles = vi.fn();
    const file = new File(["dialog"], "dialog.png", { type: "image/png" });

    root = createRoot(container);
    act(() => {
      root!.render(
        <>
          <div data-testid="main-pane" data-composer-drop-pane="" className="relative">
            <div data-testid="main-child">Main</div>
            <ComposerFileDropTarget enabled onFiles={paneOnFiles} />
          </div>
          <div data-slot="dialog-content" role="dialog" aria-modal="true">
            <div data-testid="dialog-child">New task</div>
            <ComposerFileDropTarget enabled newTask onFiles={dialogOnFiles} />
          </div>
        </>,
      );
    });

    const mainChild = container.querySelector<HTMLElement>('[data-testid="main-child"]')!;
    const dialogChild = container.querySelector<HTMLElement>('[data-testid="dialog-child"]')!;

    // Dragging over the background pane does not activate the pane overlay while modal is open
    act(() => {
      mainChild.dispatchEvent(createFileDragEvent("dragenter"));
    });
    const overlay = document.querySelector('[data-testid="composer-file-drop-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.className).toContain("fixed");
    expect(overlay!.textContent).toContain("Add images and files to your new task");

    act(() => {
      dialogChild.dispatchEvent(createFileDragEvent("drop", { files: [file] }));
    });
    expect(dialogOnFiles).toHaveBeenCalledWith([file]);
    expect(paneOnFiles).not.toHaveBeenCalled();
  });
});
