import { describe, expect, it } from "vitest";
import {
  applyCompanyPrefix,
  extractCompanyPrefixFromPath,
  isBoardPathWithoutPrefix,
  toCompanyRelativePath,
} from "./company-routes";

describe("company routes", () => {
  it("keeps public Dot consent outside company-prefixed routes", () => {
    const path = `/dot-connect/pcmcp_request_${"a".repeat(43)}`;
    expect(extractCompanyPrefixFromPath(path)).toBeNull();
    expect(applyCompanyPrefix(path, "DOT")).toBe(path);
  });
  it("keeps a company task path whose prefix matches a board route name", () => {
    expect(extractCompanyPrefixFromPath("/ORG/issues/ORG-1")).toBe("ORG");
    expect(applyCompanyPrefix("/ORG/issues/ORG-1", "ORG")).toBe("/ORG/issues/ORG-1");
    expect(applyCompanyPrefix("/ORG/issues/ORG-1", "COM")).toBe("/ORG/issues/ORG-1");
    expect(applyCompanyPrefix("/org", "ORG")).toBe("/ORG/org");
    expect(applyCompanyPrefix("/issues/ORG-1", "ORG")).toBe("/ORG/issues/ORG-1");
  });
  it("treats the task-list alias as an unprefixed board route", () => {
    expect(isBoardPathWithoutPrefix("/tasks")).toBe(true);
    expect(extractCompanyPrefixFromPath("/tasks")).toBeNull();
    expect(applyCompanyPrefix("/tasks", "PAP")).toBe("/PAP/tasks");
  });

  it("treats execution workspace paths as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123")).toBe(true);
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123/routines")).toBe(true);
    expect(extractCompanyPrefixFromPath("/execution-workspaces/workspace-123")).toBeNull();
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123",
    );
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123/routines", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123/routines",
    );
  });

  it("normalizes prefixed execution workspace paths back to company-relative paths", () => {
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123")).toBe(
      "/execution-workspaces/workspace-123",
    );
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123/routines")).toBe(
      "/execution-workspaces/workspace-123/routines",
    );
  });

  it("treats Responsibilities as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/responsibilities")).toBe(true);
    expect(extractCompanyPrefixFromPath("/responsibilities/resp-1")).toBeNull();
    expect(applyCompanyPrefix("/responsibilities/resp-1", "pap")).toBe("/PAP/responsibilities/resp-1");
    expect(toCompanyRelativePath("/PAP/responsibilities/resp-1")).toBe("/responsibilities/resp-1");
  });

  it("treats /search as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/search")).toBe(true);
    expect(extractCompanyPrefixFromPath("/search")).toBeNull();
    expect(applyCompanyPrefix("/search", "PAP")).toBe("/PAP/search");
    expect(applyCompanyPrefix("/search?q=hello%20world", "PAP")).toBe("/PAP/search?q=hello%20world");
    expect(toCompanyRelativePath("/PAP/search?q=foo")).toBe("/search?q=foo");
  });

  it("rewrites company package paths with the active prefix", () => {
    expect(applyCompanyPrefix("/company/export", "NEU")).toBe("/NEU/company/export");
    expect(applyCompanyPrefix("/company/import", "NEU")).toBe("/NEU/company/import");
    expect(applyCompanyPrefix("/org", "NEU")).toBe("/NEU/org");
  });

  it("does not double-apply the company prefix", () => {
    expect(applyCompanyPrefix("/NEU/company/export", "NEU")).toBe("/NEU/company/export");
  });

  it("normalizes prefixed company export file URLs for parsing", () => {
    expect(toCompanyRelativePath("/NEU/company/export/files/agents/ceo/AGENTS.md")).toBe(
      "/company/export/files/agents/ceo/AGENTS.md",
    );
  });

  // Regression for PAP-10257: Team Catalog navigation (auto-select + row/file
  // clicks) produces company-relative `/teams-catalog/<key>` paths. Without
  // `teams-catalog` in the board-route allowlist, `extractCompanyPrefixFromPath`
  // misread the first segment as a company prefix and `useNavigate` skipped the
  // rewrite, dropping the `/PAP/` prefix and crashing into "Company not found".
  it("re-prefixes team catalog routes so navigate preserves the company prefix", () => {
    expect(isBoardPathWithoutPrefix("/teams")).toBe(true);
    expect(isBoardPathWithoutPrefix("/teams/team-sales")).toBe(true);
    expect(extractCompanyPrefixFromPath("/teams/team-sales")).toBeNull();
    expect(applyCompanyPrefix("/teams/team-sales", "PAP")).toBe("/PAP/teams/team-sales");
    expect(toCompanyRelativePath("/PAP/teams/team-sales")).toBe("/teams/team-sales");
    expect(isBoardPathWithoutPrefix("/teams-catalog")).toBe(true);
    expect(isBoardPathWithoutPrefix("/teams-catalog/core-exec-team")).toBe(true);
    expect(extractCompanyPrefixFromPath("/teams-catalog/core-exec-team")).toBeNull();

    // Auto-select effect: `/teams-catalog/<first-key>` must gain the `/PAP/` prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // File-tree click: nested `/files/<encoded>` path is preserved under the prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team/files/TEAM.md", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team/files/TEAM.md",
    );
    // Already-prefixed paths are left untouched (idempotent — no double prefix).
    expect(applyCompanyPrefix("/PAP/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // Round-trips back to a company-relative path.
    expect(toCompanyRelativePath("/PAP/teams-catalog/core-exec-team")).toBe(
      "/teams-catalog/core-exec-team",
    );
  });

  it("treats /artifacts as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/artifacts")).toBe(true);
    expect(extractCompanyPrefixFromPath("/artifacts")).toBeNull();
    expect(applyCompanyPrefix("/artifacts", "PAP")).toBe("/PAP/artifacts");
    expect(toCompanyRelativePath("/PAP/artifacts")).toBe("/artifacts");
  });

  it("treats /audit as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/audit")).toBe(true);
    expect(extractCompanyPrefixFromPath("/audit")).toBeNull();
    expect(applyCompanyPrefix("/audit", "PAP")).toBe("/PAP/audit");
    expect(toCompanyRelativePath("/PAP/audit")).toBe("/audit");
  });

  it("treats /databases and legacy /records nested slash-path database routes as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/databases")).toBe(true);
    expect(isBoardPathWithoutPrefix("/databases/aeo/competitors")).toBe(true);
    expect(isBoardPathWithoutPrefix("/databases/item/rec-1")).toBe(true);
    expect(extractCompanyPrefixFromPath("/databases/aeo/competitors")).toBeNull();
    expect(applyCompanyPrefix("/databases", "PAP")).toBe("/PAP/databases");
    expect(applyCompanyPrefix("/databases/aeo/competitors", "PAP")).toBe("/PAP/databases/aeo/competitors");
    expect(applyCompanyPrefix("/databases/item/rec-1", "PAP")).toBe("/PAP/databases/item/rec-1");
    expect(toCompanyRelativePath("/PAP/databases/aeo/competitors")).toBe("/databases/aeo/competitors");

    expect(isBoardPathWithoutPrefix("/records")).toBe(true);
    expect(isBoardPathWithoutPrefix("/records/aeo/competitors")).toBe(true);
    expect(isBoardPathWithoutPrefix("/records/item/rec-1")).toBe(true);
    expect(extractCompanyPrefixFromPath("/records/aeo/competitors")).toBeNull();
    expect(applyCompanyPrefix("/records", "PAP")).toBe("/PAP/records");
    expect(applyCompanyPrefix("/records/aeo/competitors", "PAP")).toBe("/PAP/records/aeo/competitors");
    expect(applyCompanyPrefix("/records/item/rec-1", "PAP")).toBe("/PAP/records/item/rec-1");
    expect(toCompanyRelativePath("/PAP/records/aeo/competitors")).toBe("/records/aeo/competitors");
  });

  it("treats /requirements detail routes as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/requirements/req-1")).toBe(true);
    expect(extractCompanyPrefixFromPath("/requirements/req-1")).toBeNull();
    expect(applyCompanyPrefix("/requirements/req-1", "PAP")).toBe("/PAP/requirements/req-1");
    expect(toCompanyRelativePath("/PAP/requirements/req-1")).toBe("/requirements/req-1");
  });

  it("treats /tools routes as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/tools")).toBe(true);
    expect(isBoardPathWithoutPrefix("/tools/runtime")).toBe(true);
    expect(extractCompanyPrefixFromPath("/tools")).toBeNull();
    expect(applyCompanyPrefix("/tools", "PAP")).toBe("/PAP/tools");
    expect(applyCompanyPrefix("/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(applyCompanyPrefix("/PAP/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(toCompanyRelativePath("/PAP/tools/runtime")).toBe("/tools/runtime");
  });

  it("recognizes Decisions without retaining the legacy attention route", () => {
    expect(isBoardPathWithoutPrefix("/decisions")).toBe(true);
    expect(extractCompanyPrefixFromPath("/decisions")).toBeNull();
    expect(applyCompanyPrefix("/decisions", "PAP")).toBe("/PAP/decisions");

    expect(isBoardPathWithoutPrefix("/attention")).toBe(false);
    expect(extractCompanyPrefixFromPath("/attention")).toBe("ATTENTION");
  });

  it("treats /timeline as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/timeline")).toBe(true);
    expect(extractCompanyPrefixFromPath("/timeline")).toBeNull();
    expect(applyCompanyPrefix("/timeline", "PAP")).toBe("/PAP/timeline");
    expect(toCompanyRelativePath("/PAP/timeline")).toBe("/timeline");
  });

  it("keeps the active company on /status navigation links", () => {
    expect(isBoardPathWithoutPrefix("/status")).toBe(true);
    expect(extractCompanyPrefixFromPath("/status")).toBeNull();
    expect(applyCompanyPrefix("/status", "PAP")).toBe("/PAP/status");
    expect(applyCompanyPrefix("/PAP/status", "REA")).toBe("/PAP/status");
    expect(toCompanyRelativePath("/PAP/status")).toBe("/status");
  });

  it("treats Skill Studio create mode as an unprefixed board route", () => {
    expect(isBoardPathWithoutPrefix("/skills/studio/new")).toBe(true);
    expect(extractCompanyPrefixFromPath("/skills/studio/new")).toBeNull();
    expect(applyCompanyPrefix("/skills/studio/new?forkFrom=skill-1", "PAP")).toBe(
      "/PAP/skills/studio/new?forkFrom=skill-1",
    );
    expect(toCompanyRelativePath("/PAP/skills/studio/new?forkFrom=skill-1")).toBe(
      "/skills/studio/new?forkFrom=skill-1",
    );
  });

  it("preserves artifact deep-link anchors when applying the company prefix", () => {
    expect(applyCompanyPrefix("/issues/PAP-10205#work-product-wp-1", "PAP")).toBe(
      "/PAP/issues/PAP-10205#work-product-wp-1",
    );
    expect(applyCompanyPrefix("/issues/PAP-10306#attachment-att-1", "PAP")).toBe(
      "/PAP/issues/PAP-10306#attachment-att-1",
    );
    // Already-prefixed paths are returned untouched.
    expect(applyCompanyPrefix("/PAP/artifacts", "PAP")).toBe("/PAP/artifacts");
  });
});
