import { describe, expect, it } from "vitest";
import { paneHref, splitHash } from "./phone.js";

describe("splitHash", () => {
  it.each([
    ["#/workspaces/W/chats/C?pane=changes", "/workspaces/W/chats/C", "changes"],
    ["/projects?pane=files", "/projects", "files"],
    ["#/projects", "/projects", undefined],
    ["#/projects?pane=", "/projects", undefined],
    ["#/projects?other=1", "/projects", undefined],
    ["", "/", undefined],
    ["#", "/", undefined],
    ["#?pane=x", "/", "x"],
    ["#/a?x=1&pane=a%20b&y=2", "/a", "a b"],
  ])("splits %j into path and pane", (hash, path, pane) => {
    expect(splitHash(hash)).toEqual({ path, pane });
  });
});

describe("paneHref", () => {
  it.each([
    ["/a/b", "changes", "#/a/b?pane=changes"],
    ["/a/b", undefined, "#/a/b"],
    ["/a", "a b&c", "#/a?pane=a%20b%26c"],
  ])("links %j with pane %j", (path, pane, href) => {
    expect(paneHref(path, pane)).toBe(href);
  });

  it("round-trips an encoded pane through splitHash", () => {
    expect(splitHash(paneHref("/a", "a b&c"))).toEqual({ path: "/a", pane: "a b&c" });
  });
});
