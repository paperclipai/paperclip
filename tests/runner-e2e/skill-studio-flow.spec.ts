import { expect, test } from "@playwright/test";
import { everydayTasks } from "./everyday-cases.js";
import { editCreatedSkillThroughStudio } from "./skill-studio-flow.js";
import { fillTaskPrompt } from "./user-actions.js";

test("pastes the Skill Studio fixture as Markdown in the task composer", async ({ page }) => {
  await page.setContent('<div role="textbox" contenteditable="true"></div>');
  const editor = page.getByRole("textbox");
  await editor.evaluate(element => {
    element.addEventListener("paste", event => {
      if (!(event instanceof ClipboardEvent)) return;
      event.preventDefault();
      element.textContent = event.clipboardData?.getData("text/plain") ?? "";
      element.setAttribute("data-pasted", "true");
    });
  });

  const fixture = everydayTasks.find(task => task.id === "create-skill-studio")!;
  await fillTaskPrompt(editor, fixture.buildPrompt("fixture"));

  expect(await editor.getAttribute("data-pasted")).toBe("true");
  const prompt = await editor.textContent();
  expect(prompt?.match(/^```markdown\n([\s\S]+?)\n```$/m)?.[1]).toBe([
    "---",
    "name: release-readiness-checklist",
    "description: A bounded checklist for validating a release before handoff.",
    "---",
    "",
    "# Release Readiness Checklist",
    "",
    "1. Verify checks.",
    "2. Review evidence.",
    "3. Record the handoff.",
  ].join("\n"));
});

for (const hydrationMs of [0, 1500]) test(`Studio preserves the loaded file before editing (${hydrationMs}ms hydration)`, async ({ page }) => {
  const skillId = "owned-skill", skillName = "owned-qa-skill", marker = "Studio edit marker: owned-campaign";
  let saved = "Verify checks.", saves = 0;
  await page.exposeFunction("saveSkill", (body: string) => { saved = body; saves++; });
  await page.route("https://fixture.test/**", async route => {
    const studio = new URL(route.request().url()).pathname.includes("/skills/studio/");
    const body = studio ? `<button role="combobox">${skillName}</button>
      <div role="textbox" aria-label="editable markdown" contenteditable="true"></div>
      <button id="save">Save</button>
      <script>
        const editor=document.querySelector('[contenteditable]');
        setTimeout(()=>{editor.innerText=${JSON.stringify(saved)}},${hydrationMs});
        document.querySelector('#save').onclick=()=>window.saveSkill(editor.innerText);
      </script>` : `<article aria-label="Skill created: ${skillName}"><button id="card">View skill</button></article>
      <section id="detail" hidden><h2>${skillName}</h2>${saved.split(/\n+/).map(line => `<p>${line}</p>`).join("")}
      <a role="button" href="/QA/skills/studio/${skillId}">Open in Skill Studio</a></section>
      <script>document.querySelector('#card').onclick=()=>document.querySelector('#detail').hidden=false</script>`;
    await route.fulfill({ contentType: "text/html", body });
  });
  await page.goto("https://fixture.test/QA/issues/QA-1");
  await editCreatedSkillThroughStudio({ page, skillId, skillName, marker, deadlineAt: Date.now() + 8000,
    read: async () => ({ content: saved }) });
  expect(saves).toBe(1);
  expect(saved).toContain("Verify checks.");
  expect(saved).toContain(marker);
});

test("Studio never edits or saves an unhydrated file", async ({ page }) => {
  let saves = 0, inputs = 0;
  await page.exposeFunction("savedUnloadedFile", () => { saves++; });
  await page.exposeFunction("editedUnloadedFile", () => { inputs++; });
  await page.route("https://fixture.test/**", route => route.fulfill({ contentType: "text/html", body:
    `<article aria-label="Skill created: owned"><button onclick="document.querySelector('section').hidden=false">View</button></article>
    <section hidden><h2>owned</h2><p>Verify checks.</p><a role="button" href="/QA/skills/studio/id">Open in Skill Studio</a></section>
    <button role="combobox">owned</button><div contenteditable="true" role="textbox" aria-label="editable markdown" oninput="window.editedUnloadedFile()"></div>
    <button onclick="window.savedUnloadedFile()">Save</button>` }));
  await page.goto("https://fixture.test/QA/issues/QA-1");
  await expect(editCreatedSkillThroughStudio({ page, skillId: "id", skillName: "owned", marker: "New content", deadlineAt: Date.now() + 7000,
    read: async () => ({}) })).rejects.toMatchObject({ outcome: "failed", code: "skill_studio_load_file_failed", message: "skill_studio_load_file_failed" });
  expect(inputs).toBe(0);
  expect(saves).toBe(0);
});


test("Studio identifies a missing task card without retaining browser text", async ({ page }) => {
  await page.route("https://fixture.test/**", route => route.fulfill({ contentType: "text/html", body: "<p>No skill card</p>" }));
  await page.goto("https://fixture.test/QA/issues/QA-1?token=private-fixture-value");
  const failure = await editCreatedSkillThroughStudio({ page, skillId: "owned", skillName: "private-skill-name",
    marker: "private-marker", deadlineAt: Date.now() + 7000, read: async () => ({}) }).catch(error => error);
  expect(failure).toMatchObject({ outcome: "failed", code: "skill_studio_open_card_failed", message: "skill_studio_open_card_failed" });
  expect(JSON.stringify(failure)).not.toMatch(/private|fixture.test|token=/);
});
