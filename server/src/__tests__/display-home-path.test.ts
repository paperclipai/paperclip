import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { displayHomePathsInText, displayHomePathsInValue } from "../display-home-path.js";
import { healthRoutes } from "../routes/health.js";

describe("displayHomePathsInText", () => {
  it("shortens home directories of any user", () => {
    expect(displayHomePathsInText("/home/qteam/.paperclip/data/backups", "/home/qteam"))
      .toBe("~/.paperclip/data/backups");
    expect(displayHomePathsInText("No backups found in /home/other/backups.", "/home/qteam"))
      .toBe("No backups found in ~/backups.");
    expect(displayHomePathsInText("/Users/dev/x and /root/y", "/home/qteam")).toBe("~/x and ~/y");
  });

  it("shortens the server account's home outside /home", () => {
    expect(displayHomePathsInText("/srv/team/data/backups", "/srv/team")).toBe("~/data/backups");
    expect(displayHomePathsInText("/srv/team", "/srv/team")).toBe("~");
    expect(displayHomePathsInText("/srv/teamwork/data", "/srv/team")).toBe("/srv/teamwork/data");
  });

  it("leaves URLs and other paths alone", () => {
    expect(displayHomePathsInText("https://example.com/home/x/y", "/home/qteam")).toBe("https://example.com/home/x/y");
    expect(displayHomePathsInText("/var/lib/paperclip", "/home/qteam")).toBe("/var/lib/paperclip");
  });
});

describe("displayHomePathsInValue", () => {
  it("rewrites nested strings and keeps unchanged values", () => {
    const untouched = { a: 1, b: ["x"] };
    expect(displayHomePathsInValue(untouched, "/home/qteam")).toBe(untouched);
    expect(displayHomePathsInValue({ dir: "/home/qteam/a", list: [{ path: "/home/qteam/b" }], n: 2 }, "/home/qteam"))
      .toEqual({ dir: "~/a", list: [{ path: "~/b" }], n: 2 });
  });
});

describe("GET /health", () => {
  it("does not expose home directories", async () => {
    const app = express();
    app.use("/health", healthRoutes(undefined, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: true,
      serverInfo: {
        startedAt: "2026-01-01T00:00:00.000Z",
        git: { available: false, unavailableReason: "/home/someone/app/paperclip is not a checkout" },
      },
    } as never));
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("/home/someone");
    expect(res.body.serverInfo.git.unavailableReason).toBe("~/app/paperclip is not a checkout");
  });
});
