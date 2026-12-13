// The composer's side of the ticket's shared draft (contracts/api.md "Drafts"): which version of
// the draft went into my reply box, and what saving the reply box as the shared draft needs.

import type { TicketDraft } from "@/lib/api/types";

// The version of each ticket's shared draft that went into the composer, so clearing the composer
// by hand does not pull the same one back in, a newer one waits instead of overwriting edits, and
// a save names the version it started from.
const opened = new Map<string, number>();

/** The version of the ticket's shared draft my reply box holds, or undefined when its text is my own. */
export const openedVersion = (ticketId: string) => opened.get(ticketId);
/** My reply box now holds this version of the ticket's shared draft. */
export const markOpened = (ticketId: string, version: number) => void opened.set(ticketId, version);
/** My reply box no longer holds the shared draft. */
export const forgetOpened = (ticketId: string) => void opened.delete(ticketId);

/** Where my reply box stands against the ticket's shared draft. */
export type SharedState = "none" | "inComposer" | "newer" | "waiting";

/**
 * "inComposer": my reply box holds the draft as it stands; "newer": it holds an older version
 * someone saved over since; "waiting": the draft is there but my reply box holds my own text.
 */
export function sharedState(draft: TicketDraft | null | undefined, openedAt: number | undefined): SharedState {
  if (!draft) return "none";
  if (openedAt === undefined) return "waiting";
  return openedAt === draft.version ? "inComposer" : "newer";
}

/** What saving my reply box as the shared draft needs: the version it starts from, and what to ask first. */
export type SharedSave = { version: number; ask: null | "replace" | "changed" };

/**
 * `current` is the draft as I last heard of it (null: none), `openedAt` the version my reply box
 * holds. Saving over a teammate's draft I never opened asks to replace it; one saved by someone
 * else since I opened it asks too. Over my own last save it never asks.
 */
export function planSharedSave(current: TicketDraft | null | undefined, openedAt: number | undefined, me: string): SharedSave {
  if (!current) return { version: 0, ask: null };
  if (openedAt === current.version || current.by.user?.id === me) return { version: current.version, ask: null };
  return { version: current.version, ask: openedAt === undefined ? "replace" : "changed" };
}
