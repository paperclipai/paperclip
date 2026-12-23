import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { backfillLegacySkillVersions, companySkillService } from "../services/company-skills.js";

function makeLegacySkillRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-11-17T00:00:00Z");
  return {
    id: "skill-1",
    companyId: "company-1",
    folderId: null,
    key: "company/company-1/legacy-skill",
    slug: "legacy-skill",
    name: "Legacy Skill",
    description: null,
    markdown: "---\nname: Legacy Skill\n---\n\nFollow these instructions.\n",
    sourceType: "github",
    sourceLocator: "https://github.com/example/skills",
    sourceRef: "0123456789abcdef0123456789abcdef01234567",
    trustLevel: "markdown_only",
    compatibility: "compatible",
    fileInventory: [{ path: "SKILL.md", kind: "skill" }],
    iconUrl: null,
    color: null,
    tagline: null,
    authorName: null,
    homepageUrl: null,
    categories: [],
    accessSourceId: null,
    sharingScope: "company_only",
    publicShareToken: null,
    forkedFromSkillId: null,
    forkedFromCompanyId: null,
    starCount: 0,
    installCount: 0,
    forkCount: 0,
    currentVersionId: null,
    metadata: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFakeDb(rows: unknown[]) {
  return {
    select: () => ({
      from: () => ({
        where: async () => rows,
      }),
    }),
  } as unknown as Parameters<typeof backfillLegacySkillVersions>[0];
}

describe("backfillLegacySkillVersions", () => {
  it("commits initial Legacy conversion versions across companies and skips linked local_path skills", async () => {
    const githubRow = makeLegacySkillRow({ id: "skill-gh", companyId: "co-1", key: "acme/repo/gh", sourceType: "github" });
    const managedLocalRow = makeLegacySkillRow({
      id: "skill-ml",
      companyId: "co-2",
      key: "company/co-2/copied",
      sourceType: "local_path",
      metadata: { sourceKind: "managed_local" },
    });
    const bundledRow = makeLegacySkillRow({
      id: "skill-bundled",
      companyId: "co-1",
      key: "paperclipai/paperclip/find-skills",
      sourceType: "local_path",
      metadata: { sourceKind: "paperclip_bundled" },
    });
    const linkedLocalRow = makeLegacySkillRow({
      id: "skill-linked",
      companyId: "co-1",
      key: "local/linked",
      sourceType: "local_path",
      sourceLocator: "/tmp/linked",
      metadata: null,
    });
    const convertSkill = vi.fn(async () => {});

    const result = await backfillLegacySkillVersions(
      makeFakeDb([githubRow, managedLocalRow, bundledRow, linkedLocalRow]),
      { convertSkill },
    );

    expect(result).toEqual({
      scanned: 3,
      converted: 3,
      failed: [],
    });
    expect(convertSkill).toHaveBeenCalledTimes(3);
    expect(convertSkill).toHaveBeenCalledWith(expect.objectContaining({ id: "skill-gh", companyId: "co-1" }));
    expect(convertSkill).toHaveBeenCalledWith(expect.objectContaining({ id: "skill-ml", companyId: "co-2" }));
    expect(convertSkill).toHaveBeenCalledWith(expect.objectContaining({ id: "skill-bundled", companyId: "co-1" }));
  });

  it("leaves unconvertible skills unconverted and continues processing the rest", async () => {
    const brokenRow = makeLegacySkillRow({
      id: "skill-missing",
      companyId: "co-1",
      key: "paperclipai/paperclip/paperclip-dev",
      sourceType: "local_path",
      metadata: { sourceKind: "paperclip_bundled" },
    });
    const healthyRow = makeLegacySkillRow({
      id: "skill-url",
      companyId: "co-2",
      key: "company/co-2/url-skill",
      sourceType: "url",
    });
    const convertSkill = vi.fn(async (skill: { id: string }) => {
      if (skill.id === "skill-missing") {
        throw new Error("No SKILL.md file was found in /tmp/skills/paperclip-dev.");
      }
    });

    const result = await backfillLegacySkillVersions(makeFakeDb([brokenRow, healthyRow]), { convertSkill });

    expect(result).toEqual({
      scanned: 2,
      converted: 1,
      failed: [
        {
          companyId: "co-1",
          skillId: "skill-missing",
          key: "paperclipai/paperclip/paperclip-dev",
          reason: "No SKILL.md file was found in /tmp/skills/paperclip-dev.",
        },
      ],
    });
    expect(convertSkill).toHaveBeenCalledTimes(2);
  });

  it("captures byte-preserving file inventories via captureLegacyInstallation for external skills and honors abort signals", async () => {
    const githubRow = makeLegacySkillRow({
      id: "skill-gh",
      companyId: "co-1",
      key: "acme/repo/gh",
      sourceType: "github",
      fileInventory: [
        { path: "SKILL.md", kind: "skill" },
        { path: "assets/logo.png", kind: "asset" },
      ],
    });
    const bundledRow = makeLegacySkillRow({
      id: "skill-bundled",
      companyId: "co-1",
      key: "paperclipai/paperclip/find-skills",
      sourceType: "local_path",
      metadata: { sourceKind: "paperclip_bundled" },
    });
    const capturedFiles = [
      { path: "SKILL.md", kind: "skill" as const, content: githubRow.markdown },
      { path: "assets/logo.png", kind: "asset" as const, content: "iVBORw==", encoding: "base64" as const },
    ];
    const captureLegacyInstallation = vi.fn(async () => capturedFiles);
    const createVersion = vi.fn(async () => ({}) as never);
    const controller = new AbortController();

    const result = await backfillLegacySkillVersions(makeFakeDb([githubRow, bundledRow]), {
      service: { captureLegacyInstallation, createVersion },
      signal: controller.signal,
    });

    expect(result).toEqual({ scanned: 2, converted: 2, failed: [] });
    expect(captureLegacyInstallation).toHaveBeenCalledTimes(1);
    expect(captureLegacyInstallation).toHaveBeenCalledWith("co-1", "skill-gh", {
      skill: expect.objectContaining({ id: "skill-gh" }),
      signal: controller.signal,
    });
    expect(createVersion).toHaveBeenNthCalledWith(
      1,
      "co-1",
      "skill-gh",
      { expectedVersionId: null, label: "Legacy conversion" },
      { type: "system" },
      { skill: expect.objectContaining({ id: "skill-gh" }), fileInventory: capturedFiles },
    );
    expect(createVersion).toHaveBeenNthCalledWith(
      2,
      "co-1",
      "skill-bundled",
      { expectedVersionId: null, label: "Legacy conversion" },
      { type: "system" },
      { skill: expect.objectContaining({ id: "skill-bundled" }) },
    );

    const abortedController = new AbortController();
    abortedController.abort(new Error("Server closing"));
    const neverCalledCreate = vi.fn(async () => ({}) as never);
    const abortedResult = await backfillLegacySkillVersions(makeFakeDb([bundledRow]), {
      service: { captureLegacyInstallation, createVersion: neverCalledCreate },
      signal: abortedController.signal,
    });
    expect(abortedResult).toEqual({ scanned: 1, converted: 0, failed: [] });
    expect(neverCalledCreate).not.toHaveBeenCalled();
  });

  it("blocks executable or unpinned external legacy skills and preserves remote binary bytes with a fetch signal", async () => {
    const svc = companySkillService(makeFakeDb([]));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const execSkill = makeLegacySkillRow({
        id: "skill-exec",
        companyId: "co-1",
        key: "acme/repo/exec",
        sourceType: "github",
        trustLevel: "scripts_executables",
      }) as Parameters<typeof svc.captureLegacyInstallation>[2] extends { skill?: infer S } ? NonNullable<S> : never;
      await expect(svc.captureLegacyInstallation("co-1", "skill-exec", { skill: execSkill })).rejects.toThrow(
        "executable scripts and cannot be imported",
      );
      expect(fetchSpy).not.toHaveBeenCalled();

      const unpinnedSkill = makeLegacySkillRow({
        id: "skill-unpinned",
        companyId: "co-1",
        key: "acme/repo/unpinned",
        sourceType: "github",
        sourceRef: "main",
      }) as typeof execSkill;
      await expect(svc.captureLegacyInstallation("co-1", "skill-unpinned", { skill: unpinnedSkill })).rejects.toThrow(
        "not pinned",
      );
      expect(fetchSpy).not.toHaveBeenCalled();

      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
      fetchSpy.mockResolvedValueOnce(
        new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } }),
      );
      const binarySkill = makeLegacySkillRow({
        id: "skill-bin",
        companyId: "co-1",
        key: "acme/repo/bin",
        slug: "bin",
        sourceType: "github",
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "assets/icon.png", kind: "asset" },
        ],
        metadata: { owner: "acme", repo: "repo", repoSkillDir: "bin" },
      }) as typeof execSkill;

      const controller = new AbortController();
      const captured = await svc.captureLegacyInstallation("co-1", "skill-bin", {
        skill: binarySkill,
        signal: controller.signal,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const fetchInit = fetchSpy.mock.calls[0]?.[1];
      expect(fetchInit?.signal).toBeInstanceOf(AbortSignal);
      const imageEntry = captured.find((entry) => entry.path === "assets/icon.png");
      expect(imageEntry).toMatchObject({ path: "assets/icon.png", kind: "asset", encoding: "base64" });
      expect(Buffer.from(imageEntry!.content, "base64").equals(Buffer.from(pngBytes))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("cancels a stalled HTTP response on shutdown signal and per-file deadline without committing partial versions", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let stalledConnections = 0;
    let closedStalledConnections = 0;
    const stalledClosePromises: Array<Promise<void>> = [];
    let releaseStarted!: () => void;
    let stalledStarted = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.url?.includes("/stalled/")) {
        stalledConnections += 1;
        res.writeHead(200, { "content-type": "image/png" });
        res.write(Buffer.from([0x89, 0x50]));
        stalledClosePromises.push(
          new Promise<void>((resolveClose) => {
            res.once("close", () => {
              closedStalledConnections += 1;
              resolveClose();
            });
          }),
        );
        releaseStarted();
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from(pngBytes));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return originalFetch(`http://127.0.0.1:${port}${url.pathname}`, init);
    });
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

    try {
      const stalledSkill = makeLegacySkillRow({
        id: "skill-stalled",
        companyId: "co-1",
        key: "acme/repo/stalled",
        slug: "stalled",
        sourceType: "github",
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "assets/icon.png", kind: "asset" },
        ],
        metadata: { owner: "acme", repo: "repo", repoSkillDir: "stalled" },
      });
      const healthySkill = makeLegacySkillRow({
        id: "skill-healthy",
        companyId: "co-1",
        key: "acme/repo/healthy",
        slug: "healthy",
        sourceType: "github",
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "assets/icon.png", kind: "asset" },
        ],
        metadata: { owner: "acme", repo: "repo", repoSkillDir: "healthy" },
      });

      const svc = companySkillService(makeFakeDb([]));
      const createVersionShutdown = vi.fn(async () => ({}) as never);
      const shutdownController = new AbortController();
      const shutdownPromise = backfillLegacySkillVersions(
        makeFakeDb([stalledSkill, healthySkill]),
        {
          service: {
            captureLegacyInstallation: svc.captureLegacyInstallation,
            createVersion: createVersionShutdown,
          },
          signal: shutdownController.signal,
        },
      );

      await stalledStarted;
      shutdownController.abort(new Error("Server closing"));
      const shutdownResult = await shutdownPromise;
      await Promise.all(stalledClosePromises);
      expect(shutdownResult.scanned).toBe(2);
      expect(shutdownResult.converted).toBe(0);
      expect(createVersionShutdown).not.toHaveBeenCalled();

      stalledStarted = new Promise<void>((resolve) => {
        releaseStarted = resolve;
      });
      const deadlineController = new AbortController();
      timeoutSpy.mockImplementationOnce(() => deadlineController.signal);
      const createVersionDeadline = vi.fn(async () => ({}) as never);
      const deadlinePromise = backfillLegacySkillVersions(
        makeFakeDb([stalledSkill, healthySkill]),
        {
          service: {
            captureLegacyInstallation: svc.captureLegacyInstallation,
            createVersion: createVersionDeadline,
          },
        },
      );
      await stalledStarted;
      const controlledTimer = originalTimeout(10);
      controlledTimer.addEventListener("abort", () => deadlineController.abort(controlledTimer.reason), { once: true });
      const deadlineResult = await deadlinePromise;
      await Promise.all(stalledClosePromises);

      expect(timeoutSpy).toHaveBeenCalledWith(15_000);
      expect(stalledConnections).toBe(2);
      expect(closedStalledConnections).toBe(2);
      expect(deadlineResult.scanned).toBe(2);
      expect(deadlineResult.converted).toBe(1);
      expect(deadlineResult.failed).toHaveLength(1);
      expect(deadlineResult.failed[0]).toMatchObject({ skillId: "skill-stalled" });
      expect(createVersionDeadline).toHaveBeenCalledTimes(1);
      expect(createVersionDeadline).toHaveBeenCalledWith(
        "co-1",
        "skill-healthy",
        { expectedVersionId: null, label: "Legacy conversion" },
        { type: "system" },
        expect.objectContaining({
          skill: expect.objectContaining({ id: "skill-healthy" }),
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      fetchSpy.mockRestore();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
