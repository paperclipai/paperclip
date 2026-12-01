import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Layout } from "@/components/Layout";
import { Route, Routes } from "@/lib/router";
import { Home } from "@/pages/Home";
import { PluginLauncherProvider } from "@/plugins/launchers";

function RoutedHomePage() {
  return (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="home" element={<Home />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  );
}

const meta = {
  id: "tasks-home",
  title: "Tasks and conversations/Task creation and lifecycle/Home",
  component: RoutedHomePage,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/home"],
    docs: {
      description: {
        component:
          "Production Home page inside the app shell: a time-of-day greeting with the viewer's first name and a task composer. Enter creates the task for the chosen agent (which starts it); + opens the full new-task dialog with the title, agent and project carried over.",
      },
      story: { inline: false, height: "900px" },
    },
    paperclip: {
      capabilities: ["tasks/create"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts Layout with the shipped Home route over Storybook API fixtures. Verifies the greeting, the composer and its default agent chip; the create request itself is not sent.",
    },
  },
} satisfies Meta<typeof RoutedHomePage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop: Story = {
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("heading", { level: 1, name: /^Good (morning|afternoon|evening)/ })).toBeVisible();
    const input = await page.findByRole("textbox", { name: "Task name" });
    await expect(input).toBeVisible();
    await expect(await page.findByTestId("home-composer-agent")).toBeVisible();
  },
};

export const Typed: Story = {
  play: async () => {
    const page = within(document.body);
    const input = await page.findByRole("textbox", { name: "Task name" });
    await userEvent.type(input, "Fix the flaky retry test");
    await expect(await page.findByRole("button", { name: "Clear" })).toBeVisible();
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile", isRotated: false } },
  parameters: { layout: "fullscreen", waitForViewport: true, initialEntries: ["/PAP/home"] },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("textbox", { name: "Task name" })).toBeVisible();
  },
};
