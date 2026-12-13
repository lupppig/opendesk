import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { AIActivity, Page, Ticket } from "../api/types";
import { AI_ACTIVITY_TTL_MS, aiActivityLive } from "../aiActivity";
import { qk } from "../queries";
import { env, ticket } from "../test/fixtures";
import { applyEnvelope } from "./apply";

const run = (over: Partial<AIActivity> = {}): AIActivity => ({
  run_id: "r1",
  kind: "reply",
  label: "",
  bot: null,
  started_at: new Date().toISOString(),
  ...over,
});

const listKey = qk.tickets({ status: ["open"] });

function seed(qc: QueryClient, t: Ticket = ticket()) {
  qc.setQueryData(qk.ticket(t.id), t);
  qc.setQueryData<InfiniteData<Page<Ticket>, string | null>>(listKey, {
    pages: [{ data: [ticket({ id: "t0", number: 0 }), t], next_cursor: null } as Page<Ticket>],
    pageParams: [null],
  });
}

const detail = (qc: QueryClient) => qc.getQueryData<Ticket>(qk.ticket("t1"))?.ai_activity ?? null;
const row = (qc: QueryClient) => qc.getQueryData<InfiniteData<Page<Ticket>>>(listKey)?.pages[0].data.find((t) => t.id === "t1")?.ai_activity ?? null;

describe("Ollie working on a ticket over realtime", () => {
  it("shows a run on the ticket and its row when it starts, and drops it when it ends", () => {
    const qc = new QueryClient();
    seed(qc);
    applyEnvelope(qc, env(1, { type: "ai_activity.started", data: { ticket_id: "t1", ai_activity: run() } }), { me: "u1" });
    expect(detail(qc)?.run_id).toBe("r1");
    expect(row(qc)?.kind).toBe("reply");
    // The other row is untouched and nothing moved.
    const pages = qc.getQueryData<InfiniteData<Page<Ticket>>>(listKey)!.pages[0].data;
    expect(pages.map((t) => t.id)).toEqual(["t0", "t1"]);
    expect(pages[0].ai_activity).toBeUndefined();

    applyEnvelope(qc, env(2, { type: "ai_activity.finished", data: { ticket_id: "t1", run_id: "r1", kind: "reply", outcome: "failed" } }), { me: "u1" });
    expect(detail(qc)).toBeNull();
    expect(row(qc)).toBeNull();
  });

  it("keeps a newer run when an older one ends", () => {
    const qc = new QueryClient();
    seed(qc);
    applyEnvelope(qc, env(1, { type: "ai_activity.started", data: { ticket_id: "t1", ai_activity: run({ run_id: "r1" }) } }), { me: "u1" });
    applyEnvelope(qc, env(2, { type: "ai_activity.started", data: { ticket_id: "t1", ai_activity: run({ run_id: "r2", kind: "summary" }) } }), { me: "u1" });
    applyEnvelope(qc, env(3, { type: "ai_activity.finished", data: { ticket_id: "t1", run_id: "r1", kind: "reply", outcome: "done" } }), { me: "u1" });
    expect(detail(qc)?.run_id).toBe("r2");
    expect(row(qc)?.kind).toBe("summary");
  });

  it("updates a detail view opened by number", () => {
    const qc = new QueryClient();
    const t = ticket({ number: 42 });
    seed(qc, t);
    qc.setQueryData(qk.ticket("42"), t);
    applyEnvelope(qc, env(1, { type: "ai_activity.started", data: { ticket_id: "t1", ai_activity: run({ kind: "procedure", label: "Refunds" }) } }), { me: "u1" });
    expect(qc.getQueryData<Ticket>(qk.ticket("42"))?.ai_activity?.label).toBe("Refunds");
  });

  it("counts a marker left by a run that died as ended", () => {
    const now = Date.parse("2026-10-01T10:00:00Z");
    expect(aiActivityLive(run({ started_at: "2026-10-01T09:58:00Z" }), now)).toBe(true);
    expect(aiActivityLive(run({ started_at: new Date(now - AI_ACTIVITY_TTL_MS).toISOString() }), now)).toBe(false);
    expect(aiActivityLive(null, now)).toBe(false);
  });
});
