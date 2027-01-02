import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { buildSkillMentionHref, type AgentInstructionsFileDetail } from "@paperclipai/shared";
import { AgentFileRunNotice, PromptsTab } from "@/pages/AgentDetail";
import { EditorAutocompleteProvider } from "@/context/EditorAutocompleteContext";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { storybookAgents } from "../../fixtures/paperclipData";

const agent = { ...storybookAgents[0]!, id: "agent-files-story", adapterType: "codex_local" as const };
const root = "/instance/agents/agent-files-story/instructions";

const SKILL_PREPARE_PR_ID = "11111111-1111-4111-8111-111111111111";
const SKILL_VERIFY_ID = "22222222-2222-4222-8222-222222222222";
const SKILL_DOC_MAINT_ID = "33333333-3333-4333-8333-333333333333";

const storySkills = [
  {
    id: SKILL_PREPARE_PR_ID,
    companyId: agent.companyId,
    key: "paperclip/prepare-paperclip-pr",
    slug: "prepare-paperclip-pr",
    name: "Prepare Paperclip PR",
    description: "Prepare a Paperclip branch for PR with commits, template body, and checks.",
  },
  {
    id: SKILL_VERIFY_ID,
    companyId: agent.companyId,
    key: "paperclip/verify-paperclip",
    slug: "verify-paperclip",
    name: "Verify Paperclip",
    description: "Drive real UI or CLI journeys and capture verification evidence.",
  },
  {
    id: SKILL_DOC_MAINT_ID,
    companyId: agent.companyId,
    key: "paperclip/doc-maintenance",
    slug: "doc-maintenance",
    name: "Doc Maintenance",
    description: "Audit README and PRODUCT docs against recent git history.",
  },
];

const sampleDiagramSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="200" viewBox="0 0 520 200">
  <rect width="520" height="200" rx="12" fill="#0f172a"/>
  <rect x="28" y="64" width="132" height="72" rx="10" fill="#1e293b" stroke="#38bdf8" stroke-width="2"/>
  <text x="94" y="96" fill="#f8fafc" font-family="ui-sans-serif, system-ui" font-size="13" font-weight="600" text-anchor="middle">AGENTS.md</text>
  <text x="94" y="116" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">Rich Markdown</text>
  <path d="M160 100 H194" stroke="#64748b" stroke-width="2" marker-end="url(#arrow)"/>
  <rect x="194" y="64" width="132" height="72" rx="10" fill="#1e293b" stroke="#a78bfa" stroke-width="2"/>
  <text x="260" y="96" fill="#f8fafc" font-family="ui-sans-serif, system-ui" font-size="13" font-weight="600" text-anchor="middle">Skill Pills</text>
  <text x="260" y="116" fill="#c4b5fd" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">/verify-paperclip</text>
  <path d="M326 100 H360" stroke="#64748b" stroke-width="2"/>
  <rect x="360" y="64" width="132" height="72" rx="10" fill="#1e293b" stroke="#34d399" stroke-width="2"/>
  <text x="426" y="96" fill="#f8fafc" font-family="ui-sans-serif, system-ui" font-size="13" font-weight="600" text-anchor="middle">Fast Load</text>
  <text x="426" y="116" fill="#6ee7b7" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">Parallel + Lazy</text>
</svg>`;

const originalInstructions = [
  "# Agent instructions",
  "",
  "Read your notes in `notes/context.txt` before starting a task.",
  "",
  "## Standard workflows",
  "",
  `- Run [/verify-paperclip](${buildSkillMentionHref(SKILL_VERIFY_ID, "verify-paperclip")}) before handing off UI changes.`,
  `- Use [/prepare-paperclip-pr](${buildSkillMentionHref(SKILL_PREPARE_PR_ID, "prepare-paperclip-pr")}) when opening a pull request.`,
  `- Keep documentation fresh with [/doc-maintenance](${buildSkillMentionHref(SKILL_DOC_MAINT_ID, "doc-maintenance")}).`,
  "",
  "Keep useful files in your agent directory for future tasks.",
  "",
].join("\n");

const incomingInstructions = [
  "# Agent instructions",
  "",
  `Read your notes before starting a task. Run [/verify-paperclip](${buildSkillMentionHref(SKILL_VERIFY_ID, "verify-paperclip")}) to verify changes before handing them off.`,
  "",
].join("\n");

const noop = () => {};

const syncFailure = 'Agent file "large.bin" exceeds the 256 MiB per-file limit. This run\'s agent-folder changes were not saved; the temporary copy is discarded.';
const storageWarning = "Agent storage is full. The agent folder has reached its 2 GiB limit. Runs can continue; remove or shrink files in AGENT_HOME to free space. Changes exceeding the storage limits will not be saved.";

function AgentFilesStory({ failedSync = false, fullStorageRun = false, historicalFailures = false }: { failedSync?: boolean; fullStorageRun?: boolean; historicalFailures?: boolean }) {
  const client = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } }), []);
  const [ready, setReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(0);
  const save = useRef<(() => void) | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const simulateAgent = useRef(noop);
  const onSave = useCallback((action: (() => void) | null) => { save.current = action; }, []);
  const onCancel = useCallback((action: (() => void) | null) => { cancel.current = action; }, []);

  useEffect(() => {
    client.setQueryData(queryKeys.companySkills.list(agent.companyId), storySkills);
    client.setQueryData(queryKeys.routines.list(agent.companyId), []);

    let version = 0;
    const file = (path: string, content: string, binary = false): AgentInstructionsFileDetail => ({
      path, content, contentHash: `fixture-${++version}`, binary,
      size: binary ? 4 : new TextEncoder().encode(content).length,
      language: path.endsWith(".md") ? "markdown" : "text", markdown: path.endsWith(".md"),
      isEntryFile: path === "AGENTS.md", editable: !binary, deprecated: false, virtual: false,
    });
    const files = new Map([
      ["AGENTS.md", file("AGENTS.md", originalInstructions)],
      ["notes/context.txt", file("notes/context.txt", "Use short, concrete updates.\nKeep PR descriptions structured.\n")],
      ["assets/architecture.svg", file("assets/architecture.svg", sampleDiagramSvg, false)],
      ["cache.bin", file("cache.bin", "", true)],
    ]);
    const bundle = () => ({ agentId: agent.id, companyId: agent.companyId, persistence: "agent_files", mode: "managed",
      rootPath: root, managedRootPath: root, entryFile: "AGENTS.md", resolvedEntryPath: `${root}/AGENTS.md`, editable: true,
      warnings: [], legacyPromptTemplateActive: false, legacyBootstrapPromptTemplateActive: false,
      files: [...files.values()].map(({ content: _content, ...summary }) => summary),
    });
    simulateAgent.current = () => {
      files.set("AGENTS.md", file("AGENTS.md", incomingInstructions));
      client.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      client.invalidateQueries({ queryKey: queryKeys.agents.instructionsFile(agent.id, "AGENTS.md") });
    };
    const originalFetch = window.fetch;
    const fixture: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin);
      const base = `/api/agents/${agent.id}/instructions-bundle`;
      if (!url.pathname.startsWith(base)) return originalFetch(input, init);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const suffix = url.pathname.slice(base.length);
      const data = JSON.parse(String(init?.body ?? "{}"));
      if (suffix === "" && method === "GET") return Response.json(bundle());
      if (suffix === "/file") {
        const path = method === "PUT" ? data.path : url.searchParams.get("path")!;
        const current = files.get(path);
        if (method === "GET" && url.searchParams.get("raw") === "true") {
          if (!current) return new Response("Not found", { status: 404 });
          const contentType = path.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
          return new Response(current.content, { status: 200, headers: { "Content-Type": contentType } });
        }
        if (method === "PUT" || method === "DELETE") {
          const baseHash = method === "PUT" ? data.baseHash : url.searchParams.get("baseHash");
          if (baseHash !== (current?.contentHash ?? null)) return Response.json({ error: "This file changed after you started editing. Compare the current file before saving again." }, { status: 409 });
          if (method === "DELETE") { files.delete(path); return Response.json({ ok: true }); }
          const next = file(path, data.content);
          files.set(path, next); setSaved(count => count + 1);
          return Response.json(next);
        }
        return current ? Response.json(current) : Response.json({ error: "File not found" }, { status: 404 });
      }
      if (suffix === "/candidates") return Response.json(historicalFailures ? [1, 2, 3].map(attempt => ({
        contract: "agent_files", runId: `failed-auth-${attempt}`, entryFile: "AGENTS.md", state: "unavailable", content: null, candidateHash: null,
        errorMessage: "The registered instruction copy could not be retrieved safely before environment release. No instruction save is claimed.",
      })) : []);
      return Response.json({ error: "This action is not included in this story." }, { status: 400 });
    };
    window.fetch = fixture; setReady(true);
    return () => { if (window.fetch === fixture) window.fetch = originalFetch; client.clear(); };
  }, [client, historicalFailures]);

  return <QueryClientProvider client={client}>
    <EditorAutocompleteProvider>
      <div className="space-y-6 p-6">
        <div className="space-y-3 rounded-md border border-border bg-muted p-4">
          <p className="text-sm">Storybook simulation · Real agent instructions editor with rich Markdown + skill pills, plain text files, inline image preview, and binary downloads.</p>
          <Button variant="outline" onClick={() => simulateAgent.current()}>Simulate agent edit</Button>
          <p role="status" className="text-sm text-muted-foreground">{saved ? `${saved} file save completed in this story.` : "Saved agent files are ready for the next task."}</p>
        </div>
        {(failedSync || fullStorageRun) && <section aria-label="Affected run">
          <p className="text-sm font-medium">Affected run</p>
          <AgentFileRunNotice resultJson={{ instructionSave: { contract: "agent_files", state: failedSync ? "unavailable" : "saved",
            errorCode: failedSync ? "AGENT_FILES_LIMIT_EXCEEDED" : null,
            errorMessage: failedSync ? syncFailure : null, storageWarning: fullStorageRun ? storageWarning : null } }} />
        </section>}
        {ready && <PromptsTab agent={agent} companyId={agent.companyId} onDirtyChange={setDirty} onSavingChange={setSaving}
          onSaveActionChange={onSave} onCancelActionChange={onCancel} />}
        <div className="flex items-center justify-between border-t border-border pt-4">
          <Button variant="outline" disabled={!dirty || saving} onClick={() => cancel.current?.()}>Cancel changes</Button>
          <Button disabled={!dirty || saving} onClick={() => save.current?.()}>Save changes</Button>
        </div>
      </div>
    </EditorAutocompleteProvider>
  </QueryClientProvider>;
}

const meta = { id: "agents-persistent-files",
  title: "Agents and reusable capabilities/Hiring, configuration, and organization/Agents/Persistent files", component: AgentFilesStory, parameters: { layout: "fullscreen",
    paperclip: {
      "capabilities": [
        "agents/instructions"
      ],
      "implementation": "production",
      "boundary": "fixtures"
    },
  } } satisfies Meta<typeof AgentFilesStory>;
export default meta;
type Story = StoryObj<typeof meta>;

export const InstructionsAndFiles: Story = {};

export const RichMarkdownEditWithSkillPills: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Edit AGENTS.md" }));
    await expect(await canvas.findByTestId("instructions-markdown-editor")).toBeVisible();
    await waitFor(() => {
      const chips = canvasElement.querySelectorAll('a.paperclip-mention-chip[data-mention-kind="skill"]');
      expect(chips.length).toBeGreaterThanOrEqual(3);
    });
  },
};

export const PlainTextFile: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("context.txt"));
    await expect(await canvas.findByTestId("instructions-raw-source")).toBeVisible();
    await userEvent.click(await canvas.findByRole("button", { name: "Edit notes/context.txt" }));
    await expect(await canvas.findByTestId("instructions-text-editor")).toBeVisible();
  },
};

export const ImageAssetPreview: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("architecture.svg"));
    await expect(await canvas.findByTestId("instructions-image-preview")).toBeVisible();
    await expect(await canvas.findByRole("link", { name: /Download assets\/architecture\.svg/ })).toBeVisible();
  },
};

export const BrowserEdit: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("context.txt"));
    await userEvent.click(await canvas.findByRole("button", { name: "Edit notes/context.txt" }));
    const editor = await canvas.findByTestId("instructions-text-editor");
    await userEvent.click(editor);
    await userEvent.type(editor, "Browser edits persist for future tasks. ");
    await userEvent.click(canvas.getByRole("button", { name: "Save changes" }));
    await expect(await canvas.findByText("1 file save completed in this story.")).toBeVisible();
    await waitFor(() => expect(canvas.getByRole("button", { name: "Save changes" })).toBeDisabled());
  },
};

export const AgentEditArrives: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "Edit AGENTS.md" });
    await userEvent.click(canvas.getByRole("button", { name: "Simulate agent edit" }));
    await expect(await canvas.findByText(/verify changes before handing them off/i)).toBeVisible();
  },
};

export const BinaryFile: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("cache.bin"));
    await expect(await canvas.findByRole("link", { name: "Download cache.bin" })).toBeVisible();
  },
};

export const LastSyncWins: Story = { ...AgentEditArrives };

export const StorageLimit: Story = {
  args: { failedSync: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("note")).toHaveTextContent("256 MiB per-file limit");
    await expect(canvas.queryByRole("button", { name: "Review preserved files" })).not.toBeInTheDocument();
  },
};

export const HistoricalFailuresAfterSuccessfulSave: Story = {
  args: { historicalFailures: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "Edit AGENTS.md" });
    await userEvent.click(canvas.getByRole("button", { name: "Simulate agent edit" }));
    await expect(await canvas.findByText(/verify changes before handing them off/i)).toBeVisible();
    await expect(canvas.queryByText("Agent file sync")).not.toBeInTheDocument();
    await expect(canvas.queryByText(/could not be retrieved safely/)).not.toBeInTheDocument();
    await expect(canvas.queryByRole("alert")).not.toBeInTheDocument();
  },
};

export const StaleEditor: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Edit AGENTS.md" }));
    const editor = await canvas.findByRole("textbox");
    await userEvent.click(editor);
    await userEvent.type(editor, "Keep this unsaved draft. ");
    await userEvent.click(canvas.getByRole("button", { name: "Simulate agent edit" }));
    await userEvent.click(canvas.getByRole("button", { name: "Save changes" }));
    const retainedAlert = await canvas.findByText(/Your unsaved edits are retained\./i);
    await expect(retainedAlert).toHaveAttribute("role", "alert");
    await expect(canvas.getByRole("textbox")).toHaveTextContent("Keep this unsaved draft.");
  },
};

export const FullStorageRunWarning: Story = {
  args: { fullStorageRun: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("note")).toHaveTextContent("Runs can continue");
    await expect(canvas.getByRole("note")).toHaveTextContent("2 GiB");
    await expect(await canvas.findByRole("button", { name: "Edit AGENTS.md" })).toBeEnabled();
  },
};
