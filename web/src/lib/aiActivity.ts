// What a bot is doing on a ticket right now (contracts/agent.md "Working on a ticket"):
// Ticket.ai_activity, kept current in every cached copy of the ticket by the
// ai_activity.started and ai_activity.finished events.

import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { AIActivity, Ticket } from "./api/types";
import { qk } from "./queries";
import { cachedTicket, type TicketPages } from "./ticketCache";

/** A marker this old counts as ended, as the server reads it (domain.AIActivityTTL): its run died. */
export const AI_ACTIVITY_TTL_MS = 6 * 60_000;

/** Whether the marker still counts at `now`. */
export function aiActivityLive(a: AIActivity | null | undefined, now = Date.now()): a is AIActivity {
  return !!a && now - Date.parse(a.started_at) < AI_ACTIVITY_TTL_MS;
}

/**
 * Starts a run on the ticket (`next`), or ends the one with `runId` (`next` null): a
 * newer run's marker stays when an older one ends. Patched in place, so no list moves.
 */
export function setAIActivity(qc: QueryClient, tid: string, next: AIActivity | null, runId?: string) {
  const patch = (t: Ticket): Ticket => {
    if (next) return t.ai_activity?.run_id === next.run_id ? t : { ...t, ai_activity: next };
    if (!t.ai_activity || (runId && t.ai_activity.run_id !== runId)) return t;
    return { ...t, ai_activity: null };
  };
  const known = cachedTicket(qc, tid);
  // Detail views opened by number cache under the number.
  for (const key of [tid, ...(known ? [String(known.number), `#${known.number}`] : [])]) {
    qc.setQueryData<Ticket>(qk.ticket(key), (old) => (old && old.id === tid ? patch(old) : old));
  }
  for (const [key, data] of qc.getQueriesData<TicketPages>({ queryKey: qk.ticketLists })) {
    if (!data?.pages.some((p) => p.data.some((t) => t.id === tid))) continue;
    qc.setQueryData<TicketPages>(key, {
      ...data,
      pages: data.pages.map((p) => ({ ...p, data: p.data.map((t) => (t.id === tid ? patch(t) : t)) })),
    });
  }
}

/** The ticket's live marker, or null; wakes once when it expires, so a run that died goes away. */
export function useAIActivity(a: AIActivity | null | undefined): AIActivity | null {
  const [, wake] = useState(0);
  const live = aiActivityLive(a);
  const ends = live ? Date.parse(a.started_at) + AI_ACTIVITY_TTL_MS : 0;
  useEffect(() => {
    if (!ends) return;
    const id = window.setTimeout(() => wake((n) => n + 1), Math.max(0, ends - Date.now()) + 50);
    return () => window.clearTimeout(id);
  }, [ends]);
  return live ? a : null;
}
