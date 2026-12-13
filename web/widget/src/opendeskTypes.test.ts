// The public types (../opendesk.d.ts, served as widget/v1.d.ts) against the widget's own.
// These are checked by `tsc -b` (pnpm typecheck, and pnpm build before the app builds); main.tsx
// implements one handler per command of `OpendeskCommands`, so a command added or removed on one
// side fails there.
import { describe, expectTypeOf, it } from "vitest";
import type { Opendesk, OpendeskEvent, OpendeskEvents, OpendeskIdentity, OpendeskLocale, OpendeskTicketFields } from "../opendesk";
import type { EventName, EventPayloads } from "./controller";
import { SUPPORTED, type Locale } from "./i18n";
import type { SessionIdentity, TicketFields } from "./types";

describe("window.opendesk types", () => {
  it("match the widget's own types", () => {
    expectTypeOf<OpendeskIdentity>().toEqualTypeOf<SessionIdentity>();
    expectTypeOf<OpendeskTicketFields>().toEqualTypeOf<TicketFields>();
    expectTypeOf<OpendeskLocale>().toEqualTypeOf<Locale>();
    expectTypeOf<OpendeskEvents>().toEqualTypeOf<EventPayloads>();
    expectTypeOf<OpendeskEvent>().toEqualTypeOf<EventName>();
    expectTypeOf(SUPPORTED).items.toEqualTypeOf<OpendeskLocale>();
  });

  it("type each call", () => {
    // Never run: only compiled.
    const calls = (od: Opendesk) => {
      od("open");
      od("toggle");
      od("locale", "fr-CA");
      od("identify", { user_id: "42", user_hash: "h", company: { id: "acct-9" }, company_hash: "c", phone: "+1", fields: { widget_plan: "pro" } });
      od("ticket", { fields: { widget_order: "A-123", widget_tags: ["a"], widget_old: null } });
      od("on", "message", (m) => expectTypeOf(m.body).toEqualTypeOf<string>());
      od("on", "conversation", ({ conversation_id }) => expectTypeOf(conversation_id).toEqualTypeOf<string>());
      od("on", "open", () => {});
      // @ts-expect-error not a command
      od("hide");
      // @ts-expect-error user_id is a string
      od("identify", { user_id: 42 });
      // @ts-expect-error open takes nothing
      od("open", true);
      // @ts-expect-error not an event
      od("on", "typing", () => {});
      // @ts-expect-error ticket takes { fields }
      od("ticket", { widget_order: "A-123" });
    };
    expectTypeOf(calls).toBeFunction();
    expectTypeOf(window.opendesk).toEqualTypeOf<Opendesk | undefined>();
  });
});
