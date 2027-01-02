import { describe, expect, it } from "vitest";
import { normalizeRepositoryIdentity, repositoryIdentityKey } from "./repository-identity.js";

describe("normalizeRepositoryIdentity", () => {
  it.each([
    "https://github.com/Abc/Def",
    "https://github.com/abc/def.git",
    "https://github.com/abc/def/",
    "https://user:token@github.com/abc/def.git",
    "https://www.github.com/abc/def",
    "git@github.com:abc/def.git",
    "ssh://git@github.com/abc/def.git",
    "ssh://git@github.com:22/abc/def",
    "  https://GitHub.com/ABC/DEF.git  ",
  ])("normalizes %s to one GitHub path", (url) => {
    expect(normalizeRepositoryIdentity(url)).toEqual({
      host: "github.com",
      path: "abc/def",
      canonicalUrl: "https://github.com/abc/def",
      hostRepoId: null,
    });
  });

  it("keeps path case and HTTPS ports for other hosts", () => {
    expect(normalizeRepositoryIdentity("https://git.Example.com:8443/Group/Sub/Repo.git")).toEqual({
      host: "git.example.com:8443",
      path: "Group/Sub/Repo",
      canonicalUrl: "https://git.example.com:8443/Group/Sub/Repo",
      hostRepoId: null,
    });
  });

  it("decodes percent escapes only in URL paths", () => {
    expect(normalizeRepositoryIdentity("git@git.example.com:team/repo%2Darchive.git")?.path).toBe("team/repo%2Darchive");
    expect(normalizeRepositoryIdentity("https://git.example.com/team/repo%2Darchive.git")?.path).toBe("team/repo-archive");
  });

  it("allows single-segment and nested paths on other hosts", () => {
    expect(normalizeRepositoryIdentity("ssh://git@git.example.com/project.git")?.canonicalUrl).toBe("https://git.example.com/project");
    expect(normalizeRepositoryIdentity("git@git.example.com:project.git")?.path).toBe("project");
    expect(normalizeRepositoryIdentity("https://gitlab.com/group/sub/repo")?.path).toBe("group/sub/repo");
  });

  it("takes the host ID only from Core metadata and only for GitHub", () => {
    expect(normalizeRepositoryIdentity("https://github.com/abc/def", "123")?.hostRepoId).toBe("123");
    expect(normalizeRepositoryIdentity("https://github.com/abc/def", 123)?.hostRepoId).toBe("123");
    expect(normalizeRepositoryIdentity("https://gitlab.com/abc/def", "123")?.hostRepoId).toBeNull();
    for (const invalid of ["", "abc", "0", "-1", "12.5", 1.5, 0, null, {}, "R_kgDOabc"]) {
      expect(normalizeRepositoryIdentity("https://github.com/abc/def", invalid)?.hostRepoId).toBeNull();
    }
  });

  it.each([
    null,
    undefined,
    "",
    "/home/me/repo",
    "./repo",
    "C:\\work\\repo",
    "C:/work/repo",
    "c:/work/repo.git",
    "file:///srv/abc/def.git",
    "http://github.com/abc/def",
    "https://github.com/abc",
    "https://github.com/abc/def/tree/main",
    "git@github.com:project.git",
    "https://github.com/abc/def?x=1",
    "https://github.com/abc/def#main",
    "https://github.com/abc/../def",
    "https://github.com/abc//def",
    "not a url",
  ])("rejects %s", (url) => {
    expect(normalizeRepositoryIdentity(url)).toBeNull();
  });
});

describe("repositoryIdentityKey", () => {
  it("prefers the verified host ID and falls back to a path key", () => {
    expect(repositoryIdentityKey(normalizeRepositoryIdentity("https://github.com/abc/def", "42")!)).toBe("github.com#id:42");
    expect(repositoryIdentityKey(normalizeRepositoryIdentity("https://github.com/abc/def")!)).toBe("github.com/abc/def");
  });
});
