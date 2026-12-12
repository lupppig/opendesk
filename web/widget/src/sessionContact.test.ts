// A session without a contact (the visitor has not written yet) opens no socket and lists
// nothing; the first message makes the contact, and the widget then joins its socket and shows
// the reply. The address the email form took is verified once that contact exists.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Controller } from "./controller";
import { createMock, demoConfig } from "./mock";

describe("a session without a contact", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("joins the socket once the first message made the contact", async () => {
    const mock = createMock({ seed: "empty", latency: 5, lazyContact: true });
    const sockets = vi.fn(mock.socket);
    const c = new Controller({ base: "https://mock.invalid", key: "wk_demo", fetcher: mock.fetch, socketFactory: sockets, persist: false });
    const boot = c.boot(demoConfig("wk_demo"));
    await vi.advanceTimersByTimeAsync(200);
    await boot;
    expect(c.store.get().session?.contact).toBeNull();
    expect(c.store.get().conversations).toEqual([]);
    expect(sockets).not.toHaveBeenCalled();

    c.newConversation();
    const send = c.send("Where is my order?", []);
    await vi.advanceTimersByTimeAsync(200);
    await send;
    expect(c.store.get().session?.contact?.id).toBeTruthy();
    expect(sockets).toHaveBeenCalled();
    const id = c.store.get().active!;
    await vi.advanceTimersByTimeAsync(8000);
    const msgs = c.store.get().messages[id];
    expect(msgs.length).toBeGreaterThan(1);
    expect(msgs[msgs.length - 1].direction).toBe("outbound");
    c.stop();
    mock.dispose();
  });

  const lazyEmail = async () => {
    const mock = createMock({ seed: "empty", latency: 5, lazyContact: true });
    const c = new Controller({ base: "https://mock.invalid", key: "wk_demo", fetcher: mock.fetch, socketFactory: mock.socket, persist: false });
    const boot = c.boot({ ...demoConfig("wk_demo"), require_email: true });
    await vi.advanceTimersByTimeAsync(200);
    await boot;
    return { mock, c };
  };

  it("emails the verification link once the first message made the contact", async () => {
    const { mock, c } = await lazyEmail();
    const form = c.captureEmail("Ada", "ada@example.com");
    await vi.advanceTimersByTimeAsync(200);
    await form;
    // No contact yet, so nothing to verify and no link.
    expect(c.needsEmail()).toBe(false);
    expect(c.store.get().session?.verification?.status).toBe("none");
    expect(mock.verificationLinks).toBe(0);

    c.newConversation();
    const send = c.send("Where is my order?", []);
    await vi.advanceTimersByTimeAsync(200);
    await send;
    await vi.advanceTimersByTimeAsync(200);
    expect(c.store.get().session?.contact?.email).toBe("ada@example.com");
    expect(c.store.get().session?.verification).toMatchObject({ status: "unverified", email: "ada@example.com" });
    expect(c.store.get().session?.verification?.sent_at).toBeTruthy();
    expect(mock.verificationLinks).toBe(1);
    c.stop();
    mock.dispose();
  });

  it("sends one link when the message waited for the email form", async () => {
    const { mock, c } = await lazyEmail();
    const start = c.startWith("Where is my order?");
    await vi.advanceTimersByTimeAsync(50);
    await start;
    expect(c.store.get().queued).toBe("Where is my order?");
    const form = c.captureEmail("", "ada@example.com");
    await vi.advanceTimersByTimeAsync(400);
    await form;
    expect(c.store.get().session?.contact).toBeTruthy();
    expect(c.store.get().session?.verification?.sent_at).toBeTruthy();
    expect(mock.verificationLinks).toBe(1);
    c.stop();
    mock.dispose();
  });
});
