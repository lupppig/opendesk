import { describe, expect, it } from "vitest";
import type { TicketDraft } from "@/lib/api/types";
import { forgetOpened, markOpened, openedVersion, planSharedSave, sharedState } from "./sharedDraftState";

const draft = (version: number, by = "u-sam"): TicketDraft => ({
  ticket_id: "t1",
  body_html: "<p>Hi</p>",
  body_text: "Hi",
  attachments: [],
  by: { type: "user", name: "Sam", user: { id: by, name: "Sam", email: "sam@example.com", avatar_url: null } },
  updated_at: "2026-12-13T10:00:00Z",
  version,
});

describe("shared draft in the composer", () => {
  it("remembers which version went into the reply box", () => {
    expect(openedVersion("t9")).toBeUndefined();
    markOpened("t9", 3);
    expect(openedVersion("t9")).toBe(3);
    forgetOpened("t9");
    expect(openedVersion("t9")).toBeUndefined();
  });

  it("says where the reply box stands", () => {
    expect(sharedState(null, undefined)).toBe("none");
    expect(sharedState(draft(2), undefined)).toBe("waiting");
    expect(sharedState(draft(2), 2)).toBe("inComposer");
    expect(sharedState(draft(3), 2)).toBe("newer");
  });

  it("saves a new draft from version 0 without asking", () => {
    expect(planSharedSave(null, undefined, "u-me")).toEqual({ version: 0, ask: null });
    // The draft I opened was sent or discarded since: mine is a new one.
    expect(planSharedSave(null, 4, "u-me")).toEqual({ version: 0, ask: null });
  });

  it("saves the draft I opened from its version", () => {
    expect(planSharedSave(draft(4), 4, "u-me")).toEqual({ version: 4, ask: null });
  });

  it("asks before replacing a teammate's draft I never opened", () => {
    expect(planSharedSave(draft(1), undefined, "u-me")).toEqual({ version: 1, ask: "replace" });
  });

  it("warns when someone else saved since I opened it", () => {
    expect(planSharedSave(draft(5), 4, "u-me")).toEqual({ version: 5, ask: "changed" });
  });

  it("never asks over my own last save", () => {
    expect(planSharedSave(draft(5, "u-me"), 4, "u-me")).toEqual({ version: 5, ask: null });
    expect(planSharedSave(draft(5, "u-me"), undefined, "u-me")).toEqual({ version: 5, ask: null });
  });

  it("treats an API client's draft as someone else's", () => {
    const api: TicketDraft = { ...draft(2), by: { type: "api", name: "Claude" } };
    expect(planSharedSave(api, undefined, "u-me").ask).toBe("replace");
  });
});
