// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentMultiSelect, type AgentMultiSelectOption } from "./AgentMultiSelect";

vi.mock("@/components/AgentAvatar", () => ({
  AgentAvatar: ({ agent }: { agent: { name: string } }) => <span data-testid={`avatar-${agent.name}`} />,
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const agents: AgentMultiSelectOption[] = [
  { id: "agent-c", name: "Charlie", title: "QA Engineer" },
  { id: "agent-a", name: "Alpha", title: "Staff Engineer" },
  { id: "agent-b", name: "Bravo", title: "Security Lead" },
];

describe("AgentMultiSelect", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("pins selected agents to top by default and supports getDescription, isAgentDisabled, renderNameSuffix, and filtering", async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <AgentMultiSelect
          agents={agents}
          selectedAgentIds={new Set(["agent-c"])}
          onChange={onChange}
          getDescription={(agent) => (agent.id === "agent-a" ? "Custom platform desc" : agent.title)}
          isAgentDisabled={(agent) => agent.id === "agent-b"}
          renderNameSuffix={(agent) =>
            agent.id === "agent-c" ? <span data-testid="suffix-charlie">Owner</span> : null
          }
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement;
    expect(trigger.textContent).toContain("1 agent selected");

    await act(async () => {
      trigger.click();
    });
    await flushUi();

    const checkboxes = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]'),
    );
    expect(checkboxes.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Allow Charlie",
      "Allow Alpha",
      "Allow Bravo",
    ]);

    expect(checkboxes[0]?.getAttribute("data-state")).toBe("checked");
    expect(checkboxes[1]?.disabled).toBe(false);
    expect(checkboxes[2]?.disabled).toBe(true);
    expect(document.body.querySelector('[data-testid="suffix-charlie"]')?.textContent).toBe("Owner");
    expect(document.body.textContent).toContain("Custom platform desc");

    // Clicking disabled agent does not fire onChange
    await act(async () => {
      checkboxes[2]?.click();
    });
    expect(onChange).not.toHaveBeenCalled();

    // Filtering matches custom getDescription text
    const filterInput = document.body.querySelector<HTMLInputElement>('input[placeholder="Filter agents"]');
    expect(filterInput).not.toBeNull();
    await act(async () => {
      setInputValue(filterInput!, "platform");
    });
    const filteredCheckboxes = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]'),
    );
    expect(filteredCheckboxes.map((el) => el.getAttribute("aria-label"))).toEqual(["Allow Alpha"]);

    // Toggling enabled agent calls onChange with updated set
    await act(async () => {
      filteredCheckboxes[0]?.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(Array.from(onChange.mock.calls[0]?.[0] as Set<string>)).toEqual(["agent-c", "agent-a"]);
  });

  it("stages checkbox changes until Save is clicked when onSave is provided", async () => {
    const onSave = vi.fn();

    await act(async () => {
      root.render(
        <AgentMultiSelect
          agents={agents}
          selectedAgentIds={new Set(["agent-a"])}
          onSave={onSave}
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    await flushUi();

    const bravoCheckbox = document.body.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="Allow Bravo"]',
    );
    expect(bravoCheckbox).not.toBeNull();

    await act(async () => {
      bravoCheckbox!.click();
    });
    expect(onSave).not.toHaveBeenCalled();

    const saveButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    );
    expect(saveButton).not.toBeNull();

    await act(async () => {
      saveButton!.click();
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(Array.from(onSave.mock.calls[0]?.[0] as Set<string>).sort()).toEqual(["agent-a", "agent-b"]);
  });
});
