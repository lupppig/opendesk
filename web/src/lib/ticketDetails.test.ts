import { describe, expect, it } from "vitest";
import { defaultSidebarPrefs, normalizePrefs } from "./collab/sidebarPrefs";
import { arrange, defaultSections, foldedOf, legacyFolded, MAX_FOLDED, withDefaultArrangement, withFold, withHidden, withOrder } from "./ticketDetails";
import { placeListed } from "@/components/tickets/detail/ArrangeSections";

const storage = (items: Record<string, string>) => ({ getItem: (k: string) => items[k] ?? null });

describe("legacyFolded", () => {
  it("reads the panels this browser closed and a hidden Ollie", () => {
    expect(legacyFolded(storage({ "od-ticket-panels-closed": '["a","b"]', "od-ollie-panel": "0" }))).toEqual(["panel:a", "panel:b", "ollie"]);
  });
  it("is empty with nothing kept, an open Ollie, or unreadable storage", () => {
    expect(legacyFolded(storage({}))).toEqual([]);
    expect(legacyFolded(storage({ "od-ollie-panel": "1", "od-ticket-panels-closed": "{" }))).toEqual([]);
    expect(legacyFolded(null)).toEqual([]);
  });
});

describe("folds", () => {
  const legacy = () => ["panel:shop"];

  it("start from this browser's until the member saves their own", () => {
    const p = defaultSidebarPrefs();
    expect(foldedOf(p, legacy)).toEqual(["panel:shop"]);
    const saved = withFold(p, "links", true, legacy);
    expect(saved.ticket_details).toEqual({ folded: ["panel:shop", "links"], order: [], hidden: [] });
    // Once saved, the browser's no longer counts: unfolding the panel keeps it open.
    const opened = withFold(saved, "panel:shop", false, legacy);
    expect(foldedOf(opened, legacy)).toEqual(["links"]);
  });

  it("fold once and keep the newest past the limit", () => {
    let p = withFold(defaultSidebarPrefs(), "fields", true, () => []);
    p = withFold(p, "fields", true, () => []);
    expect(p.ticket_details?.folded).toEqual(["fields"]);
    for (let i = 0; i < MAX_FOLDED + 5; i++) p = withFold(p, `panel:${i}`, true, () => []);
    expect(p.ticket_details?.folded).toHaveLength(MAX_FOLDED);
    expect(p.ticket_details?.folded.at(-1)).toBe(`panel:${MAX_FOLDED + 4}`);
  });

  it("survive normalizing, and an older answer reads as none saved", () => {
    expect(normalizePrefs({ ...defaultSidebarPrefs(), ticket_details: { folded: ["sla", 3 as unknown as string] } as never }).ticket_details).toEqual({ folded: ["sla"], order: [], hidden: [] });
    expect(normalizePrefs({ order: [] }).ticket_details).toBeNull();
  });
});

describe("order", () => {
  const defaults = defaultSections(["shop", "crm"]);

  it("is the usual one with the contact and panels last, or first with the properties in the bar", () => {
    expect(defaults.slice(0, 2)).toEqual(["properties", "fields"]);
    expect(defaults.slice(-4)).toEqual(["customer", "panel:shop", "panel:crm", "details"]);
    expect(defaultSections(["shop"], true).slice(0, 3)).toEqual(["customer", "panel:shop", "properties"]);
  });

  it("follows the member's, with what it does not name after the section it follows by default", () => {
    const saved = ["customer", "panel:shop", "properties", "fields", "ollie", "links", "wiki", "side_conversations", "sla", "snooze", "satisfaction", "details"];
    // panel:crm was connected since: it comes after the shop panel, as it would by default.
    expect(arrange(defaults, saved)).toEqual(["customer", "panel:shop", "panel:crm", ...saved.slice(2)]);
    // A partial order: the rest keep their place relative to their default neighbours.
    expect(arrange(["a", "b", "c", "d"], ["c", "a"])).toEqual(["c", "d", "a", "b"]);
    // Sections gone (a disconnected panel) and repeats are dropped.
    expect(arrange(["a", "b"], ["panel:gone", "b", "b", "a"])).toEqual(["b", "a"]);
    expect(arrange(defaults, [])).toEqual(defaults);
  });

  it("is saved with the folds, and reset keeps the folds", () => {
    let p = withFold(defaultSidebarPrefs(), "links", true, () => []);
    p = withOrder(p, ["details", "properties", "details"], () => []);
    p = withHidden(p, "wiki", true, () => []);
    expect(p.ticket_details).toEqual({ folded: ["links"], order: ["details", "properties"], hidden: ["wiki"] });
    p = withFold(p, "sla", true, () => []);
    expect(p.ticket_details?.order).toEqual(["details", "properties"]);
    expect(withDefaultArrangement(p, () => []).ticket_details).toEqual({ folded: ["links", "sla"], order: [], hidden: [] });
  });

  it("never hides the sections a ticket needs", () => {
    let p = withHidden(defaultSidebarPrefs(), "properties", true, () => []);
    p = withHidden(p, "customer", true, () => []);
    p = withHidden(p, "snooze", true, () => []);
    expect(p.ticket_details?.hidden).toEqual([]);
    p = withHidden(withHidden(p, "wiki", true, () => []), "wiki", false, () => []);
    expect(p.ticket_details?.hidden).toEqual([]);
  });

  it("puts the listed sections in their new places around the unlisted ones", () => {
    expect(placeListed(["a", "ollie", "b", "c"], ["c", "a", "b"])).toEqual(["c", "ollie", "a", "b"]);
  });
});
