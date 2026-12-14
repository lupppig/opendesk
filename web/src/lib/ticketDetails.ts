// The details column of an open ticket, as each member arranges it (contracts/collab.md
// "Ticket details"): which sections are folded, their order and which are hidden, saved with
// the member's sidebar so it follows them to every browser and device. Until a member first
// folds or unfolds a section there, what this browser remembered from before (the connected
// products' panels, Ollie) is where they start.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { SidebarPrefs, TicketDetailsPrefs } from "./api/types";
import { useSaveSidebarPrefs } from "./collab/hooks";
import { normalizePrefs } from "./collab/sidebarPrefs";
import { q, qk } from "./queries";

/** The sections of the details column. A connected product's panel is "panel:<id>". */
export type DetailsSectionId =
  | "properties"
  | "fields"
  | "ollie"
  | "links"
  | "wiki"
  | "side_conversations"
  | "sla"
  | "snooze"
  | "satisfaction"
  | "customer"
  | "details"
  | `panel:${string}`;

/** At most this many folded, ordered or hidden sections are kept (the server's limit). */
export const MAX_FOLDED = 100;

/** The sections a ticket needs to be worked: they fold and move, and never hide. */
export const UNHIDEABLE: readonly string[] = ["properties", "customer", "snooze"];

const MIDDLE: DetailsSectionId[] = ["fields", "ollie", "links", "wiki", "side_conversations", "sla", "snooze", "satisfaction"];

/**
 * The column's sections in their usual order. The contact and the connected products' panels
 * come last, before the ticket's details; with the properties in the bar above the conversation
 * they come first, and "properties" is what stays in the column (the required skills).
 */
export function defaultSections(panelIds: readonly string[], bar = false): string[] {
  const customer = ["customer", ...panelIds.map((id) => `panel:${id}`)];
  return bar ? [...customer, "properties", ...MIDDLE, "details"] : ["properties", ...MIDDLE, ...customer, "details"];
}

/**
 * The sections in the member's order: those `order` names first in its order, and each one it
 * does not name (a panel connected since) right after the section it follows by default.
 */
export function arrange(defaults: readonly string[], order: readonly string[]): string[] {
  const known = new Set(defaults);
  const out: string[] = [];
  for (const id of order) if (known.has(id) && !out.includes(id)) out.push(id);
  let anchor = -1;
  for (const id of defaults) {
    const at = out.indexOf(id);
    if (at >= 0) {
      anchor = at;
      continue;
    }
    out.splice(anchor + 1, 0, id);
    anchor += 1;
  }
  return out;
}

const PANELS_CLOSED = "od-ticket-panels-closed";
const OLLIE_OPEN = "od-ollie-panel";

/** The folds this browser kept before they were the member's: closed panels, and Ollie when hidden. */
export function legacyFolded(storage: Pick<Storage, "getItem"> | null = safeStorage()): string[] {
  if (!storage) return [];
  const out: string[] = [];
  try {
    const v = JSON.parse(storage.getItem(PANELS_CLOSED) ?? "[]");
    if (Array.isArray(v)) for (const id of v) if (typeof id === "string" && id) out.push(`panel:${id}`);
  } catch {
    /* unreadable: nothing folded */
  }
  try {
    if (storage.getItem(OLLIE_OPEN) === "0") out.push("ollie");
  } catch {
    /* storage unavailable */
  }
  return out;
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The member's details column: the saved one, else this browser's folds and the usual order. */
export function detailsOf(p: SidebarPrefs, legacy: () => string[] = legacyFolded): TicketDetailsPrefs {
  return p.ticket_details ?? { folded: legacy(), order: [], hidden: [] };
}

/** The member's folded sections: saved ones, else what this browser kept. */
export function foldedOf(p: SidebarPrefs, legacy: () => string[] = legacyFolded): string[] {
  return detailsOf(p, legacy).folded;
}

/** The prefs with a section folded or unfolded; the oldest folds go past MAX_FOLDED. */
export function withFold(p: SidebarPrefs, id: string, folded: boolean, legacy: () => string[] = legacyFolded): SidebarPrefs {
  const d = detailsOf(p, legacy);
  const list = d.folded.filter((x) => x !== id);
  if (folded) list.push(id);
  return { ...p, ticket_details: { ...d, folded: list.slice(-MAX_FOLDED) } };
}

/** The prefs with the sections in this order (every section the column shows, as `arrange` gave them). */
export function withOrder(p: SidebarPrefs, order: readonly string[], legacy: () => string[] = legacyFolded): SidebarPrefs {
  return { ...p, ticket_details: { ...detailsOf(p, legacy), order: [...new Set(order)].slice(0, MAX_FOLDED) } };
}

/** The prefs with a section hidden or shown again; the sections a ticket needs never hide. */
export function withHidden(p: SidebarPrefs, id: string, hidden: boolean, legacy: () => string[] = legacyFolded): SidebarPrefs {
  const d = detailsOf(p, legacy);
  const list = d.hidden.filter((x) => x !== id);
  if (hidden && !UNHIDEABLE.includes(id)) list.push(id);
  return { ...p, ticket_details: { ...d, hidden: list.slice(-MAX_FOLDED) } };
}

/** The prefs with the usual order and every section shown; the folds stay. */
export function withDefaultArrangement(p: SidebarPrefs, legacy: () => string[] = legacyFolded): SidebarPrefs {
  return { ...p, ticket_details: { ...detailsOf(p, legacy), order: [], hidden: [] } };
}

/** Saves a change to the member's details column over their whole sidebar, read first when it is not here yet. */
function useSaveDetails(): (change: (p: SidebarPrefs) => SidebarPrefs) => void {
  const qc = useQueryClient();
  const save = useSaveSidebarPrefs();
  return useCallback(
    (change) => {
      void (async () => {
        let current = qc.getQueryData<SidebarPrefs>(qk.mailSidebar);
        if (!current) {
          try {
            current = await qc.fetchQuery(q.mailSidebar());
          } catch {
            return;
          }
        }
        save.mutate(change(normalizePrefs(current)));
      })();
    },
    [qc, save],
  );
}

/** Whether a section of the details column is open, and its toggle. */
export function useDetailsFold(id: DetailsSectionId): { open: boolean; toggle: () => void } {
  const { data } = useQuery(q.mailSidebar());
  const saveDetails = useSaveDetails();
  const open = !foldedOf(normalizePrefs(data)).includes(id);
  const toggle = useCallback(() => saveDetails((p) => withFold(p, id, !foldedOf(p).includes(id))), [saveDetails, id]);
  return { open, toggle };
}

/** The member's order and hidden sections of the column, and how to change them. */
export function useDetailsArrangement(defaults: readonly string[]): {
  sections: string[];
  hidden: string[];
  move: (order: string[]) => void;
  setHidden: (id: string, hidden: boolean) => void;
  reset: () => void;
  arranged: boolean;
} {
  const { data } = useQuery(q.mailSidebar());
  const saveDetails = useSaveDetails();
  const d = detailsOf(normalizePrefs(data));
  return {
    sections: arrange(defaults, d.order),
    hidden: d.hidden,
    arranged: d.order.length > 0 || d.hidden.length > 0,
    move: (order) => saveDetails((p) => withOrder(p, order)),
    setHidden: (id, hidden) => saveDetails((p) => withHidden(p, id, hidden)),
    reset: () => saveDetails((p) => withDefaultArrangement(p)),
  };
}
