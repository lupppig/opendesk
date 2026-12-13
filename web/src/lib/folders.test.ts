import { describe, expect, it } from "vitest";
import { folderById, ticketFolders } from "./folders";

describe("ticketFolders", () => {
  it("adds Snoozed after Pending only when the workspace hides snoozed tickets", () => {
    expect(ticketFolders(undefined).map((f) => f.id)).toEqual(["unassigned", "mine", "open", "pending", "solved", "spam"]);
    expect(ticketFolders(true).map((f) => f.id)).toEqual(["unassigned", "mine", "open", "pending", "snoozed", "solved", "spam"]);
    expect(folderById("snoozed")?.query).toEqual({ snoozed: true });
  });
});
