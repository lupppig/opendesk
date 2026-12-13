/**
 * Types for the opendesk chat widget's `window.opendesk`.
 *
 * Served next to the widget at https://app.opendesk.sh/widget/v1.d.ts (or /widget/v1.d.ts on a
 * self-hosted instance). Add the file to a TypeScript project, for example as `opendesk.d.ts`
 * next to your other declarations, and `window.opendesk` is typed:
 *
 *   window.opendesk?.("open");
 *   window.opendesk?.("identify", { user_id: "42", user_hash: "<hmac from your server>" });
 *
 * The widget is built against this file (web/widget/src/main.tsx), so it lists exactly the
 * commands the widget accepts. Guide: https://docs.opendesk.sh/guides/live-chat/#typescript
 */

/** A custom field value set from the page. */
export type OpendeskFieldValue = string | number | boolean | null;

/** Custom fields by key. Only keys that start with `widget_` are set; `null` clears a field. */
export type OpendeskFields = Record<string, OpendeskFieldValue>;

/** The account a user belongs to in your product (`identify` and `update`). */
export interface OpendeskCompany {
  /** Your own id for the account: links the contact to the company with this external id. */
  id: string;
  /** With a valid `company_hash`: the name of a company the widget creates. */
  name?: string;
  /** With a valid `company_hash`: the domain of a company the widget creates. */
  domain?: string;
  /** With a valid `company_hash`: the company's fields whose key starts with `widget_`. */
  fields?: OpendeskFields;
}

/**
 * Who the visitor is (`identify` and `update`). Without a valid `user_hash` the visitor is
 * anonymous and `phone`, `company` and `fields` are ignored.
 * Guide: https://docs.opendesk.sh/guides/live-chat/identity-verification/
 */
export interface OpendeskIdentity {
  /** Your own id for the user. */
  user_id?: string;
  /** Lowercase hex HMAC-SHA256 of `user_id` with the widget secret, computed on your server. */
  user_hash?: string;
  /** Lowercase hex HMAC-SHA256 of `user_id + "\n" + company.id` with the widget secret: lets `company` create the company and set its fields. */
  company_hash?: string;
  email?: string;
  name?: string;
  company?: OpendeskCompany;
  /** Contact custom fields by key; only keys that start with `widget_` are set. */
  fields?: OpendeskFields;
  avatar_url?: string;
  /** The user's phone number, set only while the contact has none. */
  phone?: string;
}

/** Ticket fields of the chats the visitor starts and writes in (`ticket`). Only keys that start with `widget_` are set; `null` clears a field. */
export type OpendeskTicketFields = Record<string, OpendeskFieldValue | string[]>;

/** The languages the widget is translated into. `locale` also takes other BCP 47 tags, such as "fr-CA", and uses the closest. */
export type OpendeskLocale = "en" | "es" | "fr" | "de" | "pt" | "it" | "nl" | "pl" | "cs" | "ja" | "zh-CN" | "ko" | "tr" | "az" | "ar";

/** What each event hands its callback (`on`). */
export interface OpendeskEvents {
  /** A reply from your team or the bot. */
  message: { conversation_id: string; body: string; from: string };
  /** The chat window opened. */
  open: void;
  /** The chat window closed. */
  close: void;
  /** The visitor started a chat. `conversation_id` is its ticket id, which the API takes. */
  conversation: { conversation_id: string };
}

export type OpendeskEvent = keyof OpendeskEvents;

/** Each command and the arguments it takes after its name. */
export interface OpendeskCommands {
  /** Sign the visitor in as a user of your product. */
  identify: [identity: OpendeskIdentity];
  /** The same as `identify`, with new values, for pages that change without reloading. */
  update: [identity: OpendeskIdentity];
  /** Add context to the visitor's chats as ticket fields, merged with what was set before. */
  ticket: [ticket: { fields: OpendeskTicketFields }];
  /** Open the chat window. */
  open: [];
  /** Close the chat window. */
  close: [];
  /** Open the chat window, or close it when it is open. */
  toggle: [];
  /** Use this language whatever the browser says. */
  locale: [locale: OpendeskLocale | (string & {})];
  /** Forget the visitor, end their session and remove the widget. Call it when a user signs out. */
  shutdown: [];
  /** Call `callback` on every `event`. */
  on: { [E in OpendeskEvent]: [event: E, callback: (payload: OpendeskEvents[E]) => void] }[OpendeskEvent];
}

export type OpendeskCommand = keyof OpendeskCommands;

/** `window.opendesk`. Calls made before the widget loads are queued in `q` and run once it does. */
export interface Opendesk {
  <C extends Exclude<OpendeskCommand, "on">>(command: C, ...args: OpendeskCommands[C]): void;
  <E extends OpendeskEvent>(command: "on", event: E, callback: (payload: OpendeskEvents[E]) => void): void;
  /** The calls queued before the widget loaded. */
  q?: ArrayLike<unknown>[];
  /** True once the widget has loaded. */
  loaded?: boolean;
}

declare global {
  interface Window {
    opendesk?: Opendesk;
  }
}
