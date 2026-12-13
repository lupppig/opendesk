// One home for pages (contracts/collab.md "Pages and the wiki"): a sidebar never arranged shows
// Pages and leaves the wiki's own row out while Pages is on; the row is one a member adds back,
// a saved sidebar keeps it as it was, and every page and wiki address still opens.

import { describe, expect, it } from "vitest";
import { installMock } from "@/mock";
import { db } from "@/mock/db";
import { dispatch } from "@/mock/router";
import { router } from "@/router";
import { resetPrefs } from "./layouts";
import { defaultSidebarPrefs, hid, isHidden, normalizePrefs, setHidden, visibleSections } from "./sidebarPrefs";

const wiki = hid.page("wiki");

async function call(method: string, path: string, body?: unknown, ws = db.workspaces[0]!.workspace.id) {
  const r = await dispatch(`http://mock${path}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { "OD-Workspace": ws } });
  return { status: r.status, body: await r.json() };
}

describe("the sidebar's default", () => {
  it("shows Pages and hides the Wiki row while Pages is on", () => {
    const p = defaultSidebarPrefs();
    expect(visibleSections(p)).toContain("pages");
    expect(isHidden(p, wiki)).toBe(true);
    // The other rows of More stay.
    for (const row of ["contacts", "knowledge", "reports"]) expect(isHidden(p, hid.page(row))).toBe(false);
  });

  it("keeps the Wiki row while Pages is off, where the wiki is the home for pages", () => {
    expect(isHidden(defaultSidebarPrefs(false), wiki)).toBe(false);
  });

  it("is what an unloaded sidebar reads, while a saved one keeps the row as saved", () => {
    expect(isHidden(normalizePrefs(null), wiki)).toBe(true);
    expect(isHidden(normalizePrefs({ order: ["inbox"], hidden: [] }), wiki)).toBe(false);
    // A saved answer without a hidden list hides nothing, as the API reads it.
    expect(normalizePrefs({ order: ["inbox"] }).hidden).toEqual([]);
  });

  it("makes the Wiki row an optional one: shown by choice, hidden again by Reset", () => {
    const shown = setHidden(defaultSidebarPrefs(), wiki, false);
    expect(isHidden(shown, wiki)).toBe(false);
    expect(isHidden(resetPrefs(shown), wiki)).toBe(true);
    expect(isHidden(resetPrefs(shown, false), wiki)).toBe(false);
  });
});

describe("the mock API's sidebar", () => {
  installMock();

  it("starts without the Wiki row, keeps a saved sidebar's, and starts with it while Pages is off", async () => {
    expect((await call("GET", "/v1/collab/sidebar")).body.hidden).toEqual([wiki]);
    // Someone who arranged their sidebar keeps the row.
    await call("PUT", "/v1/collab/sidebar", { ...defaultSidebarPrefs(), hidden: ["section:views"] });
    expect((await call("GET", "/v1/collab/sidebar")).body.hidden).toEqual(["section:views"]);
    // A member who never saved one, in a workspace with Pages off.
    const other = db.workspaces[1]!;
    other.workspace.settings.pages_enabled = false;
    try {
      expect((await call("GET", "/v1/collab/sidebar", undefined, other.workspace.id)).body.hidden).toEqual([]);
    } finally {
      other.workspace.settings.pages_enabled = true;
    }
  });
});

describe("page and wiki addresses", () => {
  const routeOf = (path: string) => router.matchRoutes(path, {}).at(-1)?.routeId;

  it("still open where they did", () => {
    expect(routeOf("/wiki")).toBe("/app/wiki/");
    expect(routeOf("/wiki/page-1")).toMatch(/^\/app\/wiki\/\$/);
    expect(routeOf("/wiki/graph")).toBe("/app/wiki/graph");
    expect(routeOf("/wiki/templates")).toBe("/app/wiki/templates");
    expect(routeOf("/wiki/trash")).toBe("/app/wiki/trash");
    expect(routeOf("/pages")).toBe("/app/pages/");
    expect(routeOf("/pages/page-1")).toMatch(/^\/app\/pages\/\$/);
  });
});
