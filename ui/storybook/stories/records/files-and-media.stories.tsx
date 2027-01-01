import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  AUTONOMOUS_COMPANY_POST_RECORD_ID,
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const meta = {
  id: "feature-records-files-and-media",
  title: "Automation and structured work/Record databases/Files and media",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/databases/aeo/blog-posts"],
    recordsFixture: {} satisfies RecordsFixtureSeedOptions,
    paperclip: {
      capabilities: ["records/files-and-media"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production RecordFilesCell, RecordMediaPreviewDialog, Kanban Board Card preview: Files & media (images and videos), and RecordDocumentSection inline Markdown images, playable videos, and file uploads backed by Paperclip assets.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TableFilesAndMediaPreview: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByText("How to run an autonomous software company"),
    ).toBeInTheDocument();

    // Table renders compact image thumbnail chip, video chip, and overflow counter (+1)
    await expect(
      canvas.getByRole("button", { name: "Preview autonomous-control-plane.jpg" }),
    ).toBeInTheDocument();
    const videoChip = canvas.getByRole("button", {
      name: "Preview control-plane-walkthrough.mp4",
    });
    await expect(videoChip).toBeInTheDocument();

    // Clicking the video chip opens the media preview dialog with a playable <video> element
    await userEvent.click(videoChip);

    const dialog = await body.findByRole("dialog", {
      name: /control-plane-walkthrough\.mp4/i,
    });
    const dialogScope = within(dialog);
    const video = dialogScope.getByLabelText(
      "Video player for control-plane-walkthrough.mp4",
    ) as HTMLVideoElement;
    const downloadLink = dialogScope.getByRole("link", { name: /Download/i });
    await expect(video).toBeInTheDocument();
    await expect(downloadLink).toBeInTheDocument();

    // Wait for real video metadata and verify rendered bounding boxes keep the video
    // inside its clipping stage and keep both controls and footer inside the viewport.
    const view = canvasElement.ownerDocument.defaultView;
    if (view && dialog.getBoundingClientRect().height > 0) {
      await waitFor(() => {
        expect(video.readyState).toBeGreaterThanOrEqual(1);
        expect(video.videoWidth).toBeGreaterThan(0);
        expect(video.videoHeight).toBeGreaterThan(0);
      });

      await waitFor(() => {
        const dialogRect = dialog.getBoundingClientRect();
        const videoRect = video.getBoundingClientRect();
        const frameRect = video.parentElement?.getBoundingClientRect();
        const stageRect = video.parentElement?.parentElement?.getBoundingClientRect();
        const downloadRect = downloadLink.getBoundingClientRect();

        expect(dialogRect.top).toBeGreaterThanOrEqual(0);
        expect(dialogRect.bottom).toBeLessThanOrEqual(view.innerHeight + 1);
        expect(videoRect.height).toBeGreaterThan(0);
        if (frameRect) {
          expect(videoRect.top).toBeGreaterThanOrEqual(frameRect.top - 1);
          expect(videoRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
          expect(videoRect.left).toBeGreaterThanOrEqual(frameRect.left - 1);
          expect(videoRect.right).toBeLessThanOrEqual(frameRect.right + 1);
        }
        if (stageRect) {
          expect(videoRect.top).toBeGreaterThanOrEqual(stageRect.top - 1);
          expect(videoRect.bottom).toBeLessThanOrEqual(stageRect.bottom + 1);
        }
        expect(videoRect.bottom).toBeLessThanOrEqual(downloadRect.top + 1);
        expect(downloadRect.bottom).toBeLessThanOrEqual(view.innerHeight + 1);
      });
    }
  },
};

export const BoardCardMediaCoverPreview: Story = {
  parameters: {
    initialEntries: ["/PAP/databases/aeo/blog-posts"],
    recordsFixture: {
      defaultViewByDatabase: {
        "aeo/blog-posts": "board",
      },
      boardViewSettings: {
        cardPreview: "files",
        colorColumns: true,
        cardSize: "medium",
      },
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByText("How to run an autonomous software company"),
    ).toBeInTheDocument();

    // Image cover cards and video cover cards render directly on the Kanban board
    await expect(
      canvas.getByRole("img", { name: "autonomous-control-plane.jpg" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("img", { name: "single-edge-relations.jpg" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByLabelText("Video preview for budget-hard-stop-demo.mp4"),
    ).toBeInTheDocument();

    // Open View settings -> Layout and confirm Card preview is set to Files & media
    await userEvent.click(canvas.getByRole("button", { name: "View settings" }));
    await userEvent.click(await body.findByRole("button", { name: /Layout/i }));

    const previewSelect = await body.findByRole("combobox", { name: "Card preview" });
    await expect(previewSelect).toHaveValue("files");
  },
};

export const DefaultBoardImageCoverPreview: Story = {
  parameters: {
    initialEntries: ["/PAP/databases/aeo/blog-posts"],
    recordsFixture: {
      defaultViewByDatabase: {
        "aeo/blog-posts": "board",
      },
      boardVisibleColumnIds: ["col-bp-media", "col-bp-format", "col-bp-publish-date"],
      boardViewSettings: {
        colorColumns: true,
        cardSize: "medium",
      },
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByText("How to run an autonomous software company"),
    ).toBeInTheDocument();

    // Even with cardPreview omitted from view settings and the Media column visible,
    // image covers render automatically at the top of Kanban cards without duplicating
    // the cover image as a raw filename pill in the card body.
    await expect(
      canvas.getByRole("img", { name: "autonomous-control-plane.jpg" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("img", { name: "single-edge-relations.jpg" }),
    ).toBeInTheDocument();
    await expect(canvas.queryByText("autonomous-control-plane.jpg")).not.toBeInTheDocument();
    await expect(canvas.queryByText("single-edge-relations.jpg")).not.toBeInTheDocument();

    // Open View settings -> Layout and confirm Card preview defaults to Files
    await userEvent.click(canvas.getByRole("button", { name: "View settings" }));
    await userEvent.click(await body.findByRole("button", { name: /Layout/i }));

    const previewGroup = await body.findByRole("radiogroup", { name: "Card preview" });
    await expect(
      within(previewGroup).getByRole("radio", { name: "Files" }),
    ).toHaveAttribute("aria-checked", "true");
  },
};

export const UploadAndRemoveFilesOnRecordProperty: Story = {
  parameters: {
    initialEntries: [`/PAP/databases/item/${AUTONOMOUS_COMPANY_POST_RECORD_ID}`],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByRole("button", {
      name: "How to run an autonomous software company",
    });

    await expect(
      await canvas.findByRole("button", {
        name: "Preview autonomous-control-plane.jpg",
      }),
    ).toBeInTheDocument();
    await expect(
      await canvas.findByRole("button", { name: "Preview governance-spec-v2.pdf" }),
    ).toBeInTheDocument();

    // Upload a new file into the Media property
    const fileInput = canvas.getByLabelText(
      "Upload files to Media for How to run an autonomous software company",
    ) as HTMLInputElement;
    const newImage = new File(["mock-png-bytes"], "launch-social-card.png", {
      type: "image/png",
    });
    await userEvent.upload(fileInput, newImage);

    await waitFor(() => {
      expect(
        canvas.getByRole("button", { name: "Preview launch-social-card.png" }),
      ).toBeInTheDocument();
    });

    // Remove the spec PDF from the Media property once upload pending state settles
    const removeSpecBtn = await canvas.findByRole("button", {
      name: "Remove governance-spec-v2.pdf",
    });
    await userEvent.click(removeSpecBtn);
    await waitFor(() => {
      expect(
        canvas.queryByRole("button", { name: "Preview governance-spec-v2.pdf" }),
      ).not.toBeInTheDocument();
    });
  },
};

export const MarkdownDocumentInlineMediaAndUpload: Story = {
  parameters: {
    initialEntries: [`/PAP/databases/item/${AUTONOMOUS_COMPANY_POST_RECORD_ID}`],
    recordsFixture: {
      seedInlineMediaOnAutonomousPost: true,
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByRole("button", {
      name: "How to run an autonomous software company",
    });

    // Read mode renders inline Markdown image, playable <video>, and downloadable PDF card
    await expect(
      canvas.getByRole("button", { name: "Open image: Control plane overview" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByLabelText("Video player for agent-handoff-demo.mp4"),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("button", { name: "Preview editorial-review-checklist.pdf" }),
    ).toBeInTheDocument();

    // Switch into Edit mode, upload a new attachment via the Attach file input, and save
    await userEvent.click(canvas.getByRole("button", { name: "Edit notes" }));

    const attachInput = (await canvas.findByLabelText(
      "Attach file to notes",
    )) as HTMLInputElement;
    const attachedDoc = new File(["benchmark summary"], "q4-benchmark-packet.pdf", {
      type: "application/pdf",
    });
    await userEvent.upload(attachInput, attachedDoc);

    const saveBtn = canvas.getByRole("button", { name: "Save" });
    await waitFor(() => {
      expect(saveBtn).toBeEnabled();
    });
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(
        canvas.getByRole("button", { name: "Preview q4-benchmark-packet.pdf" }),
      ).toBeInTheDocument();
    });
  },
};
