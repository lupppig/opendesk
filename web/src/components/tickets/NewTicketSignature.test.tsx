import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@/i18n";
import { qk } from "@/lib/queries";
import { emptyNewTicket, type NewTicketDraft } from "./newTicket";
import { NewTicketSignature } from "./NewTicketFields";
import type { NewTicketState } from "./useNewTicket";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

describe("a new ticket's signature", () => {
  let host: HTMLDivElement;
  let root: Root;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const email: NewTicketDraft = { ...emptyNewTicket, kind: "reply", channel: "email", mailbox: "m1" };
  const shown = () => [...host.querySelectorAll("div")].map((d) => d.shadowRoot?.textContent ?? "").join("");
  const render = (draft: NewTicketDraft, over: Partial<NewTicketState> = {}) =>
    act(async () => {
      const s = { draft, teamId: null, noSender: false, ...over } as unknown as NewTicketState;
      root.render(
        <QueryClientProvider client={qc}>
          <NewTicketSignature s={s} />
        </QueryClientProvider>,
      );
    });

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    qc.setQueryData(qk.newTicketVariables("m1", null), { values: {}, signature_html: "<p>Maya from Margin</p>" });
    qc.setQueryData(qk.newTicketVariables("m1", "t1"), { values: {}, signature_html: "<p>Billing team</p>" });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    qc.clear();
  });

  it("shows what the first email will carry under the editor", async () => {
    await render(email);
    expect(shown()).toContain("Maya from Margin");
    expect(host.textContent).toContain("Signature, added when it's sent");
  });

  it("follows the team picked for the ticket", async () => {
    await render(email, { teamId: "t1" });
    expect(shown()).toContain("Billing team");
    expect(shown()).not.toContain("Maya from Margin");
  });

  it("says nothing for a note, a chat, a logged request or an address that cannot send", async () => {
    for (const [draft, over] of [
      [{ ...email, kind: "note" as const }, {}],
      [{ ...email, channel: "chat" as const }, {}],
      [{ ...email, channel: "log" as const }, {}],
      [email, { noSender: true }],
    ] as const) {
      await render(draft, over);
      expect(host.textContent).toBe("");
    }
  });
});
