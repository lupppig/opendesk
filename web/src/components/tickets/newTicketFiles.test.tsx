import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/i18n";
import { api } from "@/lib/api/endpoints";
import type { Attachment, Contact, Ticket } from "@/lib/api/types";
import { q } from "@/lib/queries";
import { useSession } from "@/lib/session";
import { draftKey, newTicketDrafts } from "./newTicket";
import { useNewTicket, type NewTicketState } from "./useNewTicket";

vi.mock("@tanstack/react-router", async (orig) => ({ ...(await orig<object>()), useNavigate: () => () => {} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "ct-ada", name: "Ada Lovelace", email: "ada@example.com" } as Contact;
const key = draftKey("u-me", "w-1");
const file = (name: string) => new File(["x"], name, { type: "application/pdf" });

let host: HTMLDivElement;
let root: Root;
let s: NewTicketState;
let qc: QueryClient;

beforeEach(async () => {
  useSession.setState({ user: { id: "u-me" }, workspaceId: "w-1" } as never);
  newTicketDrafts.clear(key);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  for (const k of [q.teams().queryKey, q.brands().queryKey, q.mailboxes().queryKey]) qc.setQueryData(k, []);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  function Harness() {
    s = useNewTicket();
    return null;
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
});

afterEach(async () => {
  await act(async () => s.discard());
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("sends the files added to a new ticket with it, without the removed ones", async () => {
  let n = 0;
  vi.spyOn(api.attachments, "upload").mockImplementation(async (f: File) => ({ id: `att-${++n}`, filename: f.name }) as Attachment);
  const create = vi.spyOn(api.tickets, "create").mockResolvedValue({ id: "t-1", number: 1, assignee: null } as unknown as Ticket);

  await act(async () => s.set({ to: { contact: ada }, subject: "Quote", body: "<p>Here it is</p>", channel: "log" }));
  await act(async () => s.attach([file("quote.pdf"), file("old.pdf")]));
  expect(s.uploads.map((u) => [u.file.name, u.status])).toEqual([
    ["quote.pdf", "done"],
    ["old.pdf", "done"],
  ]);
  await act(async () => s.removeUpload(s.uploads[1].key));
  await act(async () => s.submit());

  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][0].attachment_ids).toEqual(["att-1"]);
  expect(s.uploads).toEqual([]);
});

it("waits for files still uploading, and counts them as something written", async () => {
  vi.spyOn(api.attachments, "upload").mockReturnValue(new Promise(() => {}));
  const create = vi.spyOn(api.tickets, "create");

  await act(async () => s.set({ to: { contact: ada }, subject: "Quote", body: "<p>Here it is</p>", channel: "log" }));
  await act(async () => s.attach([file("quote.pdf")]));
  expect(s.dirty).toBe(true);
  await act(async () => s.submit());

  expect(create).not.toHaveBeenCalled();
  expect(s.error).toBe("Waiting for uploads");
});

it("drops the files with a discarded draft", async () => {
  vi.spyOn(api.attachments, "upload").mockImplementation(async (f: File) => ({ id: "att-1", filename: f.name }) as Attachment);
  await act(async () => s.attach([file("quote.pdf")]));
  expect(s.dirty).toBe(true);
  await act(async () => s.discard());
  expect(s.uploads).toEqual([]);
  expect(s.dirty).toBe(false);
});
