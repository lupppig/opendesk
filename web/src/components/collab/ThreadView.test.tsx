import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConfirmProvider } from "@/components/ui/confirm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { i18n } from "@/i18n";
import { setWorkspaceId } from "@/lib/api/client";
import { api, rows } from "@/lib/api/endpoints";
import type { MailAccount, MailThreadDetail } from "@/lib/api/types";
import { qk } from "@/lib/queries";
import { installMock } from "@/mock";
import { db } from "@/mock/db";
import { ThreadView } from "./ThreadView";

// Navigation belongs to the surrounding page; the conversation renders normally.
vi.mock("@tanstack/react-router", async (original) => ({ ...await original<typeof import("@tanstack/react-router")>(), useNavigate: () => vi.fn() }));

let detail: MailThreadDetail;
let account: MailAccount;
let qc: QueryClient;
let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(async () => {
  installMock();
  setWorkspaceId(db.workspaces[0].workspace.id);
  await i18n.changeLanguage("en");
  const accounts = rows(await api.collab.accounts.list());
  account = accounts[0];
  const threads = await api.collab.threads.list({ account_id: account.id });
  detail = await api.collab.threads.get(threads.data[0].id);
  const message = detail.messages.find((m) => !m.draft);
  if (!message) throw new Error("Missing received message");
  detail = {
    ...detail, comments: [], can_act: true,
    account: { ...detail.account, reply_all: true },
    messages: [{ ...message, draft: false, outgoing: false, from: { name: "Sender", email: "sender@example.com" }, to: [{ name: "", email: account.email }], cc: [{ name: "Other", email: "other@example.com" }], reply_to: [] }],
  };
  qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(qk.collabStatus, { enabled: true });
  qc.setQueryData(qk.mailAccounts, []);
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  qc.clear();
  setWorkspaceId(null);
  vi.unstubAllGlobals();
});

function renderMarkup() {
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}><TooltipProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={() => undefined} markReadOnOpen={false} />
    </TooltipProvider></QueryClientProvider>,
  );
}

/** The footer's reply buttons, in order: the account's usual reply first. */
function replyButtons() {
  const html = renderMarkup();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...doc.querySelectorAll("footer button[aria-label]")].map((b) => b.getAttribute("aria-label")).filter((name) => name === "Reply" || name === "Reply all");
}

it("says the conversation is in your Mentions, with a way out, only while you follow it", () => {
  const doc = (following: boolean) => {
    detail = { ...detail, following };
    return new DOMParser().parseFromString(renderMarkup(), "text/html");
  };
  const control = (d: Document) => d.querySelector("button[aria-label='Remove from Mentions']");
  expect(control(doc(true))?.textContent).toBe("In your Mentions");
  expect(control(doc(false))).toBeNull();
  expect(doc(false).body.textContent).not.toContain("In your Mentions");
});

it("offers plain Reply, Forward and Comment buttons, with no mode toggle and no composer", () => {
  const doc = new DOMParser().parseFromString(renderMarkup(), "text/html");
  const names = [...doc.querySelectorAll("footer button[aria-label]")].map((b) => b.getAttribute("aria-label"));
  expect(names).toEqual(["Reply all", "Reply", "Forward", "Comment"]);
  expect(doc.querySelector("footer [aria-pressed]")).toBeNull();
  expect(doc.querySelector('footer [contenteditable="true"]')).toBeNull();
});

it("switches between an internal comment and a reply whose Send comes first", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<QueryClientProvider client={qc}><TooltipProvider><ConfirmProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={() => undefined} markReadOnOpen={false} />
    </ConfirmProvider></TooltipProvider></QueryClientProvider>);
  });
  const switchTo = (name: string) => [...host!.querySelectorAll<HTMLButtonElement>("[role='radiogroup'] [role='radio']")].find((b) => b.textContent === name);
  const comment = host.querySelector<HTMLButtonElement>("footer button[aria-label='Comment']");
  expect(comment).toBeTruthy();
  await act(async () => comment?.click());
  expect(host.querySelector("footer [role='radiogroup']")?.getAttribute("aria-label")).toBe("Choose whether to reply to the sender or comment for your team");
  expect(switchTo("Comment")?.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("Only your team sees this. It will not be sent to the sender.");
  expect(host.querySelector('footer [contenteditable="true"]')).not.toBeNull();
  // Back to a reply: the account's usual one opens; the reply buttons step aside, the comment entry stays.
  await act(async () => switchTo("Reply all")?.click());
  expect(host.textContent).not.toContain("Only your team sees this. It will not be sent to the sender.");
  expect([...host.querySelectorAll("footer button[aria-label]")].map((b) => b.getAttribute("aria-label"))).toEqual(["Comment"]);
  expect(switchTo("Reply all")?.getAttribute("aria-checked")).toBe("true");
  // Send is the composer toolbar's first button.
  const send = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send");
  const toolbar = send?.parentElement?.parentElement;
  expect(toolbar?.querySelector("button")).toBe(send);
  expect(toolbar?.querySelectorAll("button").length).toBeGreaterThan(3);
});

it("puts the focus back in the open reply when a comment switches back to it", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<QueryClientProvider client={qc}><TooltipProvider><ConfirmProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={() => undefined} markReadOnOpen={false} />
    </ConfirmProvider></TooltipProvider></QueryClientProvider>);
  });
  const switchTo = (name: string) => [...host!.querySelectorAll<HTMLButtonElement>("[role='radiogroup'] [role='radio']")].find((b) => b.textContent === name);
  await act(async () => host?.querySelector<HTMLButtonElement>("footer button[aria-label='Reply all']")?.click());
  await act(async () => switchTo("Comment")?.click());
  const back = host.querySelector<HTMLButtonElement>("footer [role='radio'][aria-checked='false']");
  back?.focus();
  frames.length = 0;
  await act(async () => back?.click());
  expect(back?.isConnected).toBe(false);
  await act(async () => frames.splice(0).forEach((cb) => cb(0)));
  const editor = host.querySelector<HTMLElement>('[contenteditable="true"]');
  expect(editor).not.toBeNull();
  expect(document.activeElement).toBe(editor);
});

it("sends the edited quote and keeps its reply target when more mail arrives", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const threadId = "reply-quote-thread";
  const original = {
    ...detail.messages[0], id: "original-message", thread_id: threadId,
    body_text: "Original text.\nSecond line.", body_html: "<p>Original text.</p><img src=\"https://example.com/tracker\">",
  };
  detail = { ...detail, thread: { ...detail.thread, id: threadId }, messages: [original] };
  const loadThread = vi.spyOn(api.collab.threads, "get").mockImplementation(async () => detail);
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  const workspace = db.workspaces[0].workspace;
  qc.setQueryData(qk.workspace, { ...workspace, settings: { ...workspace.settings, undo_send_seconds: 0 } });
  const send = vi.spyOn(api.collab, "send").mockResolvedValue({ ...original, id: "sent-reply", outgoing: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<QueryClientProvider client={qc}><TooltipProvider><ConfirmProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={() => undefined} markReadOnOpen={false} />
    </ConfirmProvider></TooltipProvider></QueryClientProvider>);
  });
  await act(async () => host?.querySelector<HTMLButtonElement>("footer button[aria-label='Reply all']")?.click());
  const editable = host.querySelector<HTMLElement & { editor: Editor }>('.tiptap[contenteditable="true"]');
  const originalQuote = editable?.querySelector("blockquote.gmail_quote");
  expect(originalQuote?.textContent).toContain("Original message");
  expect(originalQuote?.textContent).toContain("Cc: Other <other@example.com>");
  expect(originalQuote?.textContent).toContain("Original text.");
  expect(originalQuote?.querySelector("img")).toBeNull();
  const sendButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send");
  await act(async () => sendButton?.click());
  expect(send).not.toHaveBeenCalled(); // The quote alone is an empty reply.
  const dialog = document.querySelector("[role=alertdialog], [role=dialog]");
  const cancel = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent === "Cancel");
  expect(cancel).toBeTruthy();
  await act(async () => cancel?.click());
  if (!editable) throw new Error("Missing mail editor");
  await act(async () => {
    const edited = editable.editor.getHTML().replace("Second line.", "Trimmed quote.");
    editable.editor.commands.setContent("<p>My reply.</p>" + edited);
    detail = {
      ...detail,
      messages: [original, { ...original, id: "newer-message", body_text: "Newer mail.", from: { name: "Second sender", email: "second@example.com" } }],
    };
    qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  });
  await act(async () => sendButton?.click());
  expect(send).toHaveBeenCalledTimes(1);
  const sent = send.mock.calls[0][0];
  expect(sent.message_id).toBe(original.id);
  expect(sent.body_html).toContain("My reply.");
  expect(sent.body_html).toContain('<blockquote class="gmail_quote">');
  expect(sent.body_html).toContain("Trimmed quote.");
  expect(sent.body_html).not.toContain("Second line.");
  send.mockRestore();
  loadThread.mockRestore();
});

it("asks for feedback on the AI draft open in the composer from the bar under it, right of Comment", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const received = detail.messages[0];
  detail = {
    ...detail,
    messages: [
      received,
      {
        ...received, id: "ai-draft-message", draft: true, outgoing: true, in_reply_to_id: received.id,
        from: { name: "", email: account.email }, to: [{ name: "Sender", email: "sender@example.com" }], cc: [],
        drafted_by_ai: "aidevops", ai_draft: { id: "ai-1", client: "aidevops", outcome: null, has_feedback: false },
      },
    ],
  };
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<QueryClientProvider client={qc}><TooltipProvider><ConfirmProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={() => undefined} markReadOnOpen={false} />
    </ConfirmProvider></TooltipProvider></QueryClientProvider>);
  });
  const footerFeedback = () => [...host!.querySelectorAll<HTMLButtonElement>("footer button")].find((b) => b.textContent === "Give feedback");
  // Waiting: the draft's own row offers it, the bar does not.
  expect(footerFeedback()).toBeUndefined();
  const row = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("AI draft by aidevops"));
  await act(async () => row?.click());
  // Open in the composer: its row is hidden, the bar under it offers feedback after Comment.
  expect(host.textContent).not.toContain("AI draft by aidevops");
  const footerButtons = [...host.querySelectorAll<HTMLButtonElement>("footer button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  expect(footerButtons).toEqual(["Comment", "Give feedback"]);
  await act(async () => footerFeedback()?.click());
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Feedback on this AI draft");
});

it("keeps an unread conversation unread while its AI draft is reviewed and discarded, and asks for feedback at once", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const remove = vi.spyOn(api.collab.drafts, "remove").mockResolvedValue(undefined as never);
  const received = detail.messages[0];
  detail = {
    ...detail,
    thread: { ...detail.thread, unread: true },
    messages: [
      { ...received, unread: true },
      {
        ...received, id: "ai-draft-message", draft: true, outgoing: true, unread: false, in_reply_to_id: received.id,
        from: { name: "", email: account.email }, to: [{ name: "Sender", email: "sender@example.com" }], cc: [],
        drafted_by_ai: "aidevops", ai_draft: { id: "ai-1", client: "aidevops", outcome: null, has_feedback: false },
      },
    ],
  };
  qc.setQueryData(qk.mailThread(detail.thread.id), detail);
  const onAction = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<QueryClientProvider client={qc}><TooltipProvider><ConfirmProvider>
      <ThreadView threadId={detail.thread.id} onClose={() => undefined} onAction={onAction} markReadOnOpen />
    </ConfirmProvider></TooltipProvider></QueryClientProvider>);
  });
  // Opened on the waiting draft: not read.
  expect(onAction).not.toHaveBeenCalled();
  const row = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("AI draft by aidevops"));
  await act(async () => row?.click());
  await act(async () => host?.querySelector<HTMLButtonElement>("button[aria-label='Discard']")?.click());
  const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button, [role=dialog] button")].find((b) => b.textContent === "Discard");
  await act(async () => confirm?.click());
  expect(remove).toHaveBeenCalledWith("ai-draft-message");
  // Discarded: still unread, and the feedback form is open with "Should not have answered" chosen.
  expect(onAction).not.toHaveBeenCalled();
  const dialog = [...document.querySelectorAll("[role=dialog]")].find((d) => d.textContent?.includes("Feedback on this AI draft"));
  expect(dialog?.textContent).toContain("Should not have answered");
});

it("uses the account's Reply all default and keeps Reply after it", async () => {
  await api.collab.accounts.update(account.id, { reply_all: true });
  detail.account = (await api.collab.threads.get(detail.thread.id)).account;
  expect(replyButtons()).toEqual(["Reply all", "Reply"]);
});
it("uses the live account preference ahead of a stale conversation default", () => {
  qc.setQueryData(qk.mailAccounts, [{ ...account, reply_all: false }]);
  expect(replyButtons()).toEqual(["Reply", "Reply all"]);
  detail.account.reply_all = false;
  qc.setQueryData(qk.mailAccounts, [{ ...account, reply_all: true }]);
  expect(replyButtons()).toEqual(["Reply all", "Reply"]);
});
it("keeps Reply first for disabled preferences and older servers without the field", () => {
  detail.account.reply_all = false;
  expect(replyButtons()).toEqual(["Reply", "Reply all"]);
  delete detail.account.reply_all;
  expect(replyButtons()).toEqual(["Reply", "Reply all"]);
});
it("offers only Reply when Reply all adds no recipient", () => {
  detail.messages[0].cc = [];
  expect(replyButtons()).toEqual(["Reply"]);
});

it("names in the reply field who the reply goes to: the sender, or its recipient when the account wrote last", () => {
  const field = () => new DOMParser().parseFromString(renderMarkup(), "text/html").querySelector("footer button[aria-label='Reply']")?.textContent ?? "";
  const first = detail.messages[0];
  detail.messages = [{ ...first, cc: [], from: { name: "Nora Okafor", email: "nora@example.com" }, to: [{ name: "", email: account.email }], reply_to: [] }];
  expect(field()).toContain("Reply to Nora Okafor");
  detail.messages = [{ ...first, cc: [], from: { name: "Maya", email: account.email }, to: [{ name: "Nora Okafor", email: "nora@example.com" }], reply_to: [], outgoing: true }];
  expect(field()).toContain("Reply to Nora Okafor");
});
