// @vitest-environment jsdom
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ConnectionAccessDefaults } from "./ConnectionSetupFlow";

const agents = ["Alpha", "Beta", "Gamma"].map(name => ({ id: name, name }));
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;

function Access({ disabled = false }) {
  const [ids, setIds] = useState(new Set(["Alpha"]));
  return <ConnectionAccessDefaults flat companyId="test" agents={agents} disabled={disabled}
    sentence="Connects as you" authKind="api_key" grantKind="user" setGrantKind={() => {}}
    installChoice="specific" setInstallChoice={() => {}} installAgentIds={ids} setInstallAgentIds={setIds} />;
}

function render(disabled = false) {
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<Access disabled={disabled} />));
}

function button(label: string) {
  const result = [...document.querySelectorAll("button")].find(el =>
    (el.getAttribute("aria-label") ?? el.textContent?.trim()) === label);
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}

function click(label: string) {
  flushSync(() => button(label).click());
}

afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("clears the search after adding and shares chip edits with the expanded picker", () => {
  render();
  click("Add agent");
  const search = document.querySelector<HTMLInputElement>('input[placeholder="Filter agents"]')!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Beta");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  click("Select Beta");
  click("Add agent");
  expect(document.querySelector<HTMLInputElement>('input[placeholder="Filter agents"]')?.value).toBe("");
  click("Select Gamma");
  click("Remove Alpha");
  click("Change");
  expect(button("2 agents selected")).toBeTruthy();
  click("Remove Beta");
  expect(button("1 agent selected")).toBeTruthy();
});

it("disables adding and hides removal when editing is disabled", () => {
  render(true);
  expect(host.querySelector('[aria-label="Add agent"]')).toBeNull();
  expect(host.querySelector('[aria-label="Remove Alpha"]')).toBeNull();
});
