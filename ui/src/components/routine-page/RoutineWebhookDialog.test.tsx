// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { RoutineTrigger } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutineWebhookDialog } from "./RoutineWebhookDialog";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const webhook = {
  id: "trigger-1",
  companyId: "company-1",
  routineId: "routine-1",
  kind: "webhook",
  label: null,
  enabled: true,
  setupPending: false,
  signingMode: "hmac_sha256",
  webhookUrl: "https://paperclip.example/api/routine-triggers/public/abc/fire",
} as unknown as RoutineTrigger;

describe("RoutineWebhookDialog key control", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onReplaceKey = vi.fn();

  beforeEach(() => {
    onReplaceKey.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function replaceKeyButton(trigger: Partial<RoutineTrigger>, secret: string | null = null) {
    await act(async () => root.render(
      <RoutineWebhookDialog
        open
        onOpenChange={() => {}}
        routineTitle="Daily report"
        trigger={{ ...webhook, ...trigger } as RoutineTrigger}
        secret={secret}
        onCreate={() => {}}
        onReplaceKey={onReplaceKey}
        onSetPaused={() => {}}
        onRemove={() => {}}
      />,
    ));
    return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(button => button.textContent === "Replace key");
  }

  // The API guidance (server/src/routes/openapi.ts) tells agents to name this button.
  it.each([
    ["signed", { signingMode: "hmac_sha256" }],
    ["bearer", { signingMode: "bearer" }],
    ["GitHub", { signingMode: "github_hmac" }],
    ["unfinished", { setupPending: true }],
  ] as [string, Partial<RoutineTrigger>][])("offers Replace key for a saved %s webhook", async (_name, trigger) => {
    const button = await replaceKeyButton(trigger);
    expect(button?.disabled).toBe(false);
    await act(async () => button!.click());
    expect(onReplaceKey).toHaveBeenCalledOnce();
  });

  it("hides Replace key while the new key is shown and for a webhook without a key", async () => {
    expect(await replaceKeyButton({}, "new-key")).toBeUndefined();
    expect(await replaceKeyButton({ signingMode: "none" })).toBeUndefined();
  });
});
