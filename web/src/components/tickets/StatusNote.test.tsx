import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ticket, TicketPatch } from "@/lib/api/types";
import { qk } from "@/lib/queries";
import { StatusNoteProvider } from "./StatusNote";
import { useBulkUpdate, useUpdateTicket } from "./useTicketActions";

const update = vi.fn();
const bulk = vi.fn();
vi.mock("@/lib/api/endpoints", () => ({ api: { tickets: { update: (id: string, p: unknown) => update(id, p), bulk: (b: unknown) => bulk(b) }, workspaces: { current: vi.fn() } } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ticket = { id: "t-1", number: 1, subject: "Invoice", status: "open", tags: [], fields: {}, contact: null, assignee: null, custom: {} } as unknown as Ticket;
const after = vi.fn();

function Harness() {
  const u = useUpdateTicket();
  const b = useBulkUpdate();
  const go = (patch: TicketPatch) => u.mutate({ id: "t-1", patch });
  return (
    <div>
      <button onClick={() => go({ status: "pending" })}>pending</button>
      <button onClick={() => go({ status: "solved" })}>solved</button>
      <button onClick={() => go({ priority: "high" })}>priority</button>
      <button onClick={() => u.mutateThen({ id: "t-1", patch: { snoozed_until: "2999-01-01T09:00:00Z" } }, after)}>snooze</button>
      <button onClick={() => b.mutate({ ids: ["t-1", "t-2"], patch: { status: "on_hold" } })}>bulk</button>
    </div>
  );
}

describe("the note a workspace asks for when a ticket waits", () => {
  let root: Root;

  beforeEach(() => {
    update.mockReset().mockResolvedValue({ ...ticket, status: "pending", tags: [] });
    bulk.mockReset().mockResolvedValue({ data: [], updated: 2, deleted: 0 });
    after.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  async function mount(required: string[]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(qk.workspace, { settings: { note_required_statuses: required } });
    qc.setQueryData(qk.ticket("t-1"), ticket);
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <StatusNoteProvider>
            <Harness />
          </StatusNoteProvider>
        </QueryClientProvider>,
      ),
    );
  }
  const button = (name: string | RegExp) =>
    [...document.querySelectorAll("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent ?? "")))!;
  const click = (name: string | RegExp) => act(async () => button(name).click());
  const note = () => document.querySelector<HTMLTextAreaElement>("textarea");
  const write = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note(), text);
      note()!.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("asks why, and sends the note with the change", async () => {
    await mount(["pending", "on_hold"]);
    await click("pending");
    expect(update).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Why set this ticket to Pending?");

    expect(button(/^Set to Pending$/).disabled).toBe(true);
    await write("  Waiting for the invoice ");
    await click(/^Set to Pending$/);
    expect(update).toHaveBeenCalledWith("t-1", { status: "pending", note: "Waiting for the invoice" });
    expect(note()).toBeNull();
  });

  it("sends nothing when the person backs out", async () => {
    await mount(["pending"]);
    await click("pending");
    await click("Cancel");
    expect(update).not.toHaveBeenCalled();
    expect(note()).toBeNull();
    expect(document.body.textContent).not.toContain("Couldn't update");
  });

  it("does not ask for a status the workspace did not pick, or for a change that is not a status", async () => {
    await mount(["on_hold"]);
    await click("pending");
    await click("solved");
    await click("priority");
    expect(note()).toBeNull();
    expect(update.mock.calls.map((c) => c[1])).toEqual([{ status: "pending" }, { status: "solved" }, { priority: "high" }]);
  });

  it("asks when solving or closing is picked too", async () => {
    await mount(["solved"]);
    await click("solved");
    expect(document.body.textContent).toContain("Why set this ticket to Solved?");
    await write("Refund sent");
    await click(/^Set to Solved$/);
    expect(update).toHaveBeenCalledWith("t-1", { status: "solved", note: "Refund sent" });
  });

  it("asks for nothing while the setting is off", async () => {
    await mount([]);
    await click("pending");
    expect(note()).toBeNull();
    expect(update).toHaveBeenCalledWith("t-1", { status: "pending" });
  });

  it("asks for a snooze, which puts the ticket on hold, and follows up only once it is made", async () => {
    await mount(["on_hold"]);
    await click("snooze");
    expect(document.body.textContent).toContain("Why set this ticket to On hold?");
    await click("Cancel");
    expect(update).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();

    await click("snooze");
    await write("Back after the audit");
    await click(/^Set to On hold$/);
    expect(update).toHaveBeenCalledWith("t-1", { snoozed_until: "2999-01-01T09:00:00Z", note: "Back after the audit" });
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("follows up at once when no note is asked for", async () => {
    await mount([]);
    await click("snooze");
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("asks once for a bulk change and names how many tickets get the note", async () => {
    await mount(["on_hold"]);
    await click("bulk");
    expect(document.body.textContent).toContain("each of the 2 tickets");
    await write("Vendor outage");
    await click(/^Set to On hold$/);
    expect(bulk).toHaveBeenCalledWith({ ids: ["t-1", "t-2"], patch: { status: "on_hold", note: "Vendor outage" } });
  });
});
