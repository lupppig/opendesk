// Mock bots working on tickets (contracts/agent.md "Working on a ticket"): sets
// Ticket.ai_activity and publishes ai_activity.started and ai_activity.finished, as the
// AI jobs do around a run.

import type { AIActivity, BotRef, Ticket } from "@/lib/api/types";
import type { WsData } from "./db";
import { publish } from "./gateway";
import { nowIso, uuid } from "./util";

/** Starts a run on the ticket; the returned function ends it. */
export function startWork(ws: WsData, t: Ticket, kind: AIActivity["kind"], bot: BotRef | null, label = ""): (failed?: boolean) => void {
  const a: AIActivity = { run_id: uuid(), kind, label, bot, started_at: nowIso() };
  t.ai_activity = a;
  publish(ws, "ai_activity.started", { ticket_id: t.id, ai_activity: a });
  return (failed = false) => {
    if (t.ai_activity?.run_id === a.run_id) t.ai_activity = null;
    publish(ws, "ai_activity.finished", { ticket_id: t.id, run_id: a.run_id, kind, outcome: failed ? "failed" : "done" });
  };
}

/** A run already going when the demo opens, started a few seconds ago. */
export function seedWork(t: Ticket, kind: AIActivity["kind"], bot: BotRef | null, label = "") {
  t.ai_activity = { run_id: uuid(), kind, label, bot, started_at: new Date(Date.now() - 12_000).toISOString() };
}
