import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, within } from "storybook/test";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { DocumentEditor, type DocumentEditorProps } from "@/components/document-editor/DocumentEditor";
import type { DocumentEditorMode } from "@/components/document-editor/review/types";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { askedThreads, MENTIONS, SAMPLE_DOCUMENT, sampleThreads, suggestionFor, useStoryDocument } from "../../fixtures/documentEditor";

const meta = {
  id: "components-document-editor",
  title: "Tasks and conversations/Documents, attachments, and work products/Components/Document editor",
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["documents-artifacts/documents", "documents-artifacts/annotations"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Mounts the production DocumentEditor on a local document and local comments. Type, press / for blocks, select text to format or comment, and switch between Editing, Suggesting and Viewing. A comment sent to an agent stays on the page and gets a fixed answer after four seconds. Uploads become local object URLs. No API requests.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function Stage({
  markdown,
  threads,
  mode,
  width,
  ...props
}: {
  markdown: string;
  threads?: (markdown: string) => DocumentAnnotationThreadWithComments[];
  mode?: DocumentEditorMode;
  width?: string;
} & Partial<DocumentEditorProps>) {
  const story = useStoryDocument(markdown, threads?.(markdown), mode);
  const [tab, setTab] = useState("plan");
  const [tabs, setTabs] = useState([{ key: "plan", title: "Winter launch plan" }, { key: "notes", title: "Release notes" }]);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className={`mx-auto px-4 ${width ?? ""}`}>
        <DocumentEditor
          layout="page"
          value={story.value}
          onChange={story.setValue}
          mode={story.mode}
          review={story.review}
          mentions={MENTIONS}
          taskPrefixes={["PAP"]}
          imageUploadHandler={async (file) => URL.createObjectURL(file)}
          headingHref={(slug) => `${window.location.href.split("#")[0]}#${slug}`}
          openHref={() => undefined}
          chrome={{
            title: "Winter launch plan",
            tabs,
            activeTab: tab,
            onSelectTab: setTab,
            onCreateTab: async (title) => {
              const key = title.toLowerCase().replace(/\W+/g, "-");
              setTabs((current) => [...current, { key, title }]);
              setTab(key);
            },
            onModeChange: story.setMode,
            canEdit: !props.readOnly,
            canSuggest: true,
            editDisabledReason: "This document is locked",
            onCopyLink: () => undefined,
            menuItems: <DropdownMenuItem>Version history</DropdownMenuItem>,
          }}
          {...props}
        />
      </div>
    </div>
  );
}

export const Editing: Story = {
  render: () => <Stage markdown={SAMPLE_DOCUMENT} />,
};

export const CommentsAndSuggestions: Story = {
  name: "Comments and suggestions",
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} />,
};

export const SendToAnAgent: Story = {
  name: "Send a comment to an agent",
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId("document-comments-toggle"));
    const panel = within(await canvas.findByTestId("document-comments-panel"));
    const picker = panel.getAllByTestId("document-comment-recipient")[0]!;
    await expect(picker).toHaveTextContent("Only people");
    await userEvent.click(picker);
    await expect(await screen.findByPlaceholderText("Send to…")).toBeVisible();
  },
};

export const AgentAnswers: Story = {
  name: "Answers from agents",
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={askedThreads} />,
};

export const Suggesting: Story = {
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} mode="suggesting" />,
};

export const Viewing: Story = {
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} mode="viewing" />,
};

export const Locked: Story = {
  name: "Locked document",
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} mode="viewing" readOnly />,
};

export const SidePanel: Story = {
  name: "In a side panel",
  render: () => <Stage markdown={SAMPLE_DOCUMENT} threads={sampleThreads} width="max-w-lg" />,
};

export const EmptyDocument: Story = {
  name: "Empty document",
  render: () => <Stage markdown="" />,
};

const FORMATS = `<!-- toc -->

# Heading 1

## Heading 2

### Heading 3

#### Heading 4

Plain, **bold**, *italic*, <u>underline</u>, ~~strike~~, \`code\`, H<sub>2</sub>O, x<sup>2</sup>, [a link](https://example.com), <span data-color="red">red text</span> and <mark data-color="green">a green highlight</mark>.

<!-- doc: align=center -->
This paragraph is centered.

<!-- doc: indent=2 line-spacing=1.5 -->
This paragraph is indented and has more space between its lines, which you can see when the text is long enough to wrap onto a second line in the page column.

> A quote.

> [!NOTE]
> A note.

> [!TIP]
> A tip.

> [!IMPORTANT]
> Something important.

> [!WARNING]
> A warning.

> [!CAUTION]
> A caution.

1. First
2. Second
   - Nested
     - Deeper

- [x] Finished
- [ ] Open

---

<table>
<tr><th>Region</th><th>Plan</th><th>Price</th></tr>
<tr><td rowspan="2">Europe</td><td data-color="green">Team</td><td data-align="right">20</td></tr>
<tr><td>Business</td><td data-align="right">45</td></tr>
</table>

\`\`\`latex
E = mc^2
\`\`\`

\`\`\`csv
Month,Signups
October,120
November,180
\`\`\`
`;

export const EveryFormat: Story = {
  name: "Every format",
  render: () => <Stage markdown={FORMATS} />,
};

export const FormatSuggestions: Story = {
  name: "Formatting and block suggestions",
  render: () => (
    <Stage
      markdown={SAMPLE_DOCUMENT}
      threads={(markdown) => {
        const threads = sampleThreads(markdown);
        const [, suggestion] = threads;
        return [
          { ...suggestion!, id: "format", suggestion: suggestionFor(markdown, "open questions", "**open questions**") },
          { ...suggestion!, id: "removed", suggestion: suggestionFor(markdown, "- [ ] Check the pricing table\n", "") },
          { ...suggestion!, id: "added", suggestion: suggestionFor(markdown, "## Checklist", "## Risks\n\nThe upgrade test finds a blocker.\n\n## Checklist") },
        ];
      }}
    />
  ),
};
