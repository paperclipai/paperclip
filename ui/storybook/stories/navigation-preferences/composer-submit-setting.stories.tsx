import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ComposerSubmitSetting } from "@/components/ComposerSubmitSetting";
import { useComposerSubmit } from "@/hooks/useComposerSubmitKey";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { storybookAuthSession } from "../../fixtures/paperclipData";
import { prepareFixtureApi, type FixtureState } from "../../support/capability-gaps/api";

/** The setting beside a plain multiline input that uses the shared send behavior. */
function SettingWithInput() {
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const send = () => { setSent((all) => [...all, text]); setText(""); };
  const { onKeyDown, shortcutLabel } = useComposerSubmit(send);
  return (
    <div className="max-w-3xl space-y-4">
      <ComposerSubmitSetting />
      <Textarea aria-label="Message" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} />
      <Button title={`Send (${shortcutLabel})`} onClick={send}>Send</Button>
      <p data-testid="sent-count" className="text-sm text-muted-foreground">Sent: {sent.length}</p>
    </div>
  );
}

const meta = {
  id: "feature-composer-submit-setting",
  title: "Oversight and operation/Navigation, profile, and announcements/Send shortcut preference",
  component: SettingWithInput,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["navigation-preferences/preferences"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Personal send shortcut card from Settings → Profile beside an input that uses the shared send behavior. API writes are simulated and retained only for this story.",
    },
  },
  beforeEach: ({ parameters }) => {
    let submitWithModEnter: boolean | null = parameters.initial ?? null;
    const preference = () => ({
      userId: storybookAuthSession.user.id, coordinatorWorkspaceEnabled: true, timeZone: null, submitWithModEnter, updatedAt: null,
    });
    return prepareFixtureApi([
      { path: "/api/instance/settings/experimental", method: "GET", read: () => ({ enableLegacyComposerSubmit: false }) },
      { path: "/api/workspace-preferences/me", method: "GET", read: preference },
      { path: /\/api\/companies\/[^/]+\/workspace-preferences\/me$/, method: "PUT", read: ({ body }) => {
        submitWithModEnter = body.submitWithModEnter === true;
        return preference();
      } },
    ], parameters.fixtureState as FixtureState).cleanup;
  },
} satisfies Meta<typeof SettingWithInput>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OffByDefault: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole("switch")).toBeEnabled());
    await expect(canvas.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  },
};
export const TurnOnAndSend: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("switch");
    await waitFor(() => expect(toggle).toBeEnabled());
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    const input = canvas.getByRole("textbox", { name: "Message" });
    await userEvent.type(input, "one{Enter}two");
    await expect(input).toHaveValue("one\ntwo");
    await expect(canvas.getByTestId("sent-count")).toHaveTextContent("Sent: 0");
    await userEvent.type(input, "{Control>}{Enter}{/Control}");
    await expect(canvas.getByTestId("sent-count")).toHaveTextContent("Sent: 1");
  },
};
export const SaveFailed: Story = {
  parameters: { fixtureState: "mutation-failure" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole("switch")).toBeEnabled());
    await userEvent.click(canvas.getByRole("switch"));
    await expect(await canvas.findByRole("alert")).toBeVisible();
    await expect(canvas.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  },
};
