import { h, render } from "preact";
import { describe, expect, it } from "vitest";
import { Controller } from "./controller";
import { demoConfig } from "./mock";
import { Store, useStore } from "./store";
import { App } from "./ui";

/** Lets Preact run its after-paint work (requestAnimationFrame, or a 35 ms timeout). */
const settle = () => new Promise((r) => setTimeout(r, 80));

describe("useStore", () => {
  it("shows a change made right after the first render", async () => {
    const store = new Store();
    const el = document.createElement("div");
    function Lang() {
      return h("span", null, useStore(store).lang);
    }
    render(h(Lang, null), el);
    store.set({ lang: "fr" });
    await settle();
    expect(el.textContent).toBe("fr");
  });
});

describe("widget boot", () => {
  it("shows the launcher when the config and a new visitor's session answer at once", async () => {
    // A new visitor's session has no contact yet, so nothing else updates the widget after it.
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    const fetcher = async (url: string) =>
      url.includes("/v1/widget/config")
        ? json(demoConfig("wk_test"))
        : json({ visitor_token: "vt", contact: null, gateway_url: "", ws_token: "", unread: 0, unread_latest: null });
    const c = new Controller({ base: "https://api.test", key: "wk_test", fetcher, socketFactory: () => undefined as never, persist: false });
    const el = document.createElement("div");
    document.body.appendChild(el);
    // As main.tsx does: render, then boot in the same task.
    render(h(App, { c }), el);
    await c.boot();
    await settle();
    expect(el.querySelector("button.launcher")?.getAttribute("aria-label")).toBe("Open chat");
    render(null, el);
    el.remove();
  });
});
