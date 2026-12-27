export interface LintFinding {
  ruleId: string;
  severity: "error" | "warn";
  message: string;
  deduction: number;
}

export interface DecisionViewLintResult {
  score: number;
  pass: boolean;
  errors: number;
  warnings: number;
  findings: LintFinding[];
}

/**
 * Strips `data:image/...` URIs and `<svg>...</svg>` blocks so artwork colors
 * inside inline SVGs are not misclassified as hardcoded CSS theme colors.
 */
function stripEmbeddedArtwork(html: string): string {
  return html
    .replace(/data:image\/[^"'\s)]+/gi, "data:image/REDACTED")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "<svg></svg>");
}

/**
 * Static quality linter for `request_decision_view` HTML payloads.
 * Checks against the 5 Hard Rules from `skills/paperclip/references/decision-view-design-guide.md`.
 */
export function lintDecisionView(input: {
  html: string;
  data?: Record<string, unknown> | null;
}): DecisionViewLintResult {
  const html = input.html || "";
  const scrubbed = stripEmbeddedArtwork(html);
  const findings: LintFinding[] = [];

  // 1. No duplicate outer h1/h2 headings
  if (/<h[12]\b[^>]*>/i.test(scrubbed)) {
    findings.push({
      ruleId: "no-outer-heading",
      severity: "error",
      message:
        "Contains <h1> or <h2> — Paperclip's card header already displays the title and prompt.",
      deduction: 20,
    });
  }

  // 2. No Submit / Cancel buttons inside the sandboxed iframe (allow quiet .pv-ghost-btn inline disclosure cancel)
  const hasSubmitBtn =
    /<button\b[^>]*type=["']submit["']/i.test(scrubbed) ||
    /<button\b[^>]*>[\s\S]{0,60}?\b(submit|confirm decision|cancel review|cancel decision)\b[\s\S]{0,60}?<\/button>/i.test(
      scrubbed,
    );
  const hasOuterCancelBtn = [
    ...scrubbed.matchAll(/<button\b([^>]*)>([\s\S]{0,40}?)<\/button>/gi),
  ].some(
    ([, attrs, label]) =>
      /^\s*cancel\s*$/i.test(label.replace(/<[^>]+>/g, "")) &&
      !/\bpv-ghost-btn\b/.test(attrs),
  );
  const hasSubmitCancelBtn = hasSubmitBtn || hasOuterCancelBtn;
  if (hasSubmitCancelBtn) {
    findings.push({
      ruleId: "no-submit-cancel-buttons",
      severity: "error",
      message:
        "Renders a Submit or Cancel button inside the iframe — Paperclip owns the trusted commit footer.",
      deduction: 25,
    });
  }

  // 3. No hardcoded theme hex colors in CSS rules (outside var() fallbacks)
  const styleBlocks = [...scrubbed.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((m) => m[1])
    .join("\n");
  const inlineStyles = [...scrubbed.matchAll(/\bstyle=["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .join("\n");
  const cssText = `${styleBlocks}\n${inlineStyles}`;
  // Remove var(--foo, #fallback) before checking for bare hex colors
  const cssWithoutVarFallbacks = cssText.replace(/var\([^)]*\)/g, "");
  const hardcodedHexMatches = cssWithoutVarFallbacks.match(
    /(?:background(?:-color)?|color|border(?:-color)?)\s*:\s*[^;{}]*#[0-9a-f]{3,8}\b/gi,
  );
  if (hardcodedHexMatches && hardcodedHexMatches.length > 0) {
    findings.push({
      ruleId: "no-hardcoded-theme-hex",
      severity: "error",
      message: `Found ${hardcodedHexMatches.length} hardcoded hex color(s) in CSS — use var(--pv-*) or var(--color-*) tokens so dark & light mode both work.`,
      deduction: 20,
    });
  }

  // 4. No raw unstyled <input type="range">
  const rangeInputs = [...scrubbed.matchAll(/<input\b[^>]*type=["']range["'][^>]*>/gi)];
  const unstyledRange = rangeInputs.some((m) => !/\bpv-slider\b/.test(m[0]));
  if (unstyledRange) {
    findings.push({
      ruleId: "no-raw-range-input",
      severity: "error",
      message: 'Uses raw <input type="range"> without .pv-slider class.',
      deduction: 15,
    });
  }

  // 5. No raw unstyled <textarea>
  const textareas = [...scrubbed.matchAll(/<textarea\b[^>]*>/gi)];
  const unstyledTextarea = textareas.some((m) => !/\bpv-prose\b/.test(m[0]));
  if (unstyledTextarea) {
    findings.push({
      ruleId: "no-raw-textarea",
      severity: "warn",
      message: "Uses raw <textarea> without .pv-prose class (exposes browser resize grip).",
      deduction: 10,
    });
  }

  // 6. Must call window.paperclip.setDraft(...) (directly or via an alias like `var api = window.paperclip; api.setDraft(...)`)
  const hasPaperclipBridge = /\bpaperclip\b/.test(html);
  const callsSetDraft = /\.\s*setDraft\s*\(/.test(html);
  if (!hasPaperclipBridge || !callsSetDraft) {
    findings.push({
      ruleId: "uses-set-draft",
      severity: "error",
      message: "Never calls window.paperclip.setDraft({ value, summary, valid }).",
      deduction: 25,
    });
  }

  // 7. Should honor window.paperclip.readOnly
  if (!/\breadOnly\b/.test(html)) {
    findings.push({
      ruleId: "honors-read-only",
      severity: "warn",
      message: "Does not reference readOnly — settled views should lock interactive controls.",
      deduction: 5,
    });
  }

  // 8. Should use pre-injected .pv-* micro-kit
  if (!/\bpv-(root|list|row|tabs|seg|prose|card|chip|slider|diff|bar)\b/.test(scrubbed)) {
    findings.push({
      ruleId: "uses-pv-kit",
      severity: "warn",
      message: "Does not use the pre-injected .pv-* micro-kit primitives.",
      deduction: 10,
    });
  }

  // 9. No ALL-CAPS SaaS form labels
  if (/text-transform\s*:\s*uppercase/i.test(cssText)) {
    findings.push({
      ruleId: "no-all-caps-labels",
      severity: "warn",
      message: "Uses text-transform: uppercase — prefer quiet sentence-case .pv-label headings.",
      deduction: 10,
    });
  }

  // 10. Avoid excessive custom border declarations (nested boxes)
  const customBorderCount = (styleBlocks.match(/\bborder(?:-top|-bottom|-left|-right)?\s*:/gi) || [])
    .length;
  if (customBorderCount > 4) {
    findings.push({
      ruleId: "no-excessive-borders",
      severity: "warn",
      message: `Defines ${customBorderCount} custom CSS border rules — rely on .pv-list/.pv-row hairlines instead of nested boxes.`,
      deduction: 10,
    });
  }

  const totalDeduction = findings.reduce((sum, f) => sum + f.deduction, 0);
  const score = Math.max(0, 100 - totalDeduction);
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;

  return {
    score,
    pass: errors === 0 && score >= 85,
    errors,
    warnings,
    findings,
  };
}

export function formatLintScorecard(
  entries: Array<{ label: string; result: DecisionViewLintResult }>,
): string {
  const lines = [
    "Decision View Quality Lint Scorecard",
    "====================================",
  ];
  for (const { label, result } of entries) {
    const badge = result.pass ? "PASS" : "FAIL";
    lines.push(
      `[${badge}] ${String(result.score).padStart(3, " ")}/100  ${label}` +
        (result.findings.length > 0
          ? `  (${result.errors} err, ${result.warnings} warn)`
          : ""),
    );
    for (const f of result.findings) {
      lines.push(`         - [${f.severity}] ${f.ruleId}: ${f.message}`);
    }
  }
  const passed = entries.filter((e) => e.result.pass).length;
  lines.push("------------------------------------");
  lines.push(`Summary: ${passed}/${entries.length} passed`);
  return lines.join("\n");
}
