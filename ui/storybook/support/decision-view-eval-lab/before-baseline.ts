import type { DecisionViewArchetype } from "./types";

/**
 * Intentionally unguided baseline modeled on the live staging test (PAP-11720):
 * - Duplicates Paperclip's card header (second title + subtitle + second summary badge)
 * - Stacks nested bordered boxes inside an already-bordered card
 * - Uses ALL-CAPS SaaS form labels, raw <textarea> resize handles, raw <input type="range">
 * - Hardcodes dark hex colors (breaks light mode) and renders a redundant Submit button
 */
export const BEFORE_UNGUIDED_BASELINE: DecisionViewArchetype = {
  id: "00-before-unguided",
  number: 0,
  slug: "before-unguided-baseline",
  name: "Before: Unguided PAP-11720-Style Form",
  shortName: "Before (Unguided)",
  category: "Baseline",
  title: "Review Wave 1 launch copy",
  prompt: "Approve or tweak X Thread, Launch Blog, and Discord copy before publishing.",
  submitLabel: "Approve launch copy",
  defaultHeight: 420,
  whatMakesItGood:
    "Negative control: demonstrates every anti-pattern the Design Kit eliminates (double header, nested boxes, ALL-CAPS labels, raw textarea/slider chrome, hardcoded hexes).",
  data: {
    xPost:
      "Most agent approvals break down when you want to say 'yes to 6, tweak 2 lines in the third'. Interactive Decision Views let agents attach real review UIs right inside a Paperclip thread.",
    rollout: 25,
  },
  html: `<!doctype html>
<html>
<head>
<style>
  body { background: #14161a; color: #f1f5f9; padding: 12px; font-family: system-ui, sans-serif; }
  .outer-box { border: 1px solid #2e3440; border-radius: 10px; padding: 14px; background: #1c1f26; }
  h2 { margin: 0 0 4px 0; font-size: 16px; color: #ffffff; }
  .sub { font-size: 12px; color: #94a3b8; margin: 0 0 12px 0; }
  .banner { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 8px 10px; font-size: 12px; color: #93c5fd; margin-bottom: 12px; }
  .section-box { border: 1px solid #2e3440; border-radius: 8px; padding: 12px; background: #14161a; margin-bottom: 10px; }
  label { display: block; text-transform: uppercase; letter-spacing: 0.08em; font-size: 10px; font-weight: 700; color: #94a3b8; margin-bottom: 6px; }
  textarea { width: 100%; min-height: 76px; background: #0f1115; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 8px; }
  .btn-row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; border-top: 1px solid #2e3440; padding-top: 10px; }
  .btn-primary { background: #2563eb; color: #ffffff; border: 1px solid #3b82f6; border-radius: 6px; padding: 6px 12px; font-size: 12px; }
  .btn-ghost { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; border-radius: 6px; padding: 6px 12px; font-size: 12px; }
</style>
</head>
<body>
  <div class="outer-box">
    <h2>Review Wave 1 Launch Copy</h2>
    <p class="sub">Approve or tweak X Thread, Launch Blog, and Discord copy before publishing.</p>
    <div class="banner">Summary: 1 of 3 deliverables reviewed · Ready to publish</div>
    <div class="section-box">
      <label>X THREAD COPY (DRAFT)</label>
      <textarea id="copy"></textarea>
    </div>
    <div class="section-box">
      <label>INITIAL ROLLOUT PERCENTAGE</label>
      <input id="pct" type="range" min="10" max="100" value="25" style="width:100%" />
    </div>
    <div class="btn-row">
      <button type="button" class="btn-ghost">Cancel</button>
      <button type="submit" class="btn-primary">Submit Review</button>
    </div>
  </div>
  <script>
    var copy = document.getElementById("copy");
    copy.value = (window.paperclip.data && window.paperclip.data.xPost) || "";
    function emit() {
      window.paperclip.setDraft({
        value: { xPost: copy.value, rollout: Number(document.getElementById("pct").value) },
        summary: "X copy edited · Rollout " + document.getElementById("pct").value + "%"
      });
    }
    copy.addEventListener("input", emit);
    document.getElementById("pct").addEventListener("input", emit);
    emit();
  </script>
</body>
</html>`,
};
