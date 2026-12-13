import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { i18n } from "@/i18n";
import { ConfirmProvider } from "@/components/ui/confirm";
import { RealActionsPanel, useRealActions } from "./RealActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function Playground() {
  const real = useRealActions();
  return <RealActionsPanel on={real.on} onChange={real.change} />;
}

const open = () => act(async () => root.render(<ConfirmProvider><Playground /></ConfirmProvider>));
const close = () => act(async () => root.render(<ConfirmProvider>{null}</ConfirmProvider>));
const toggle = () => document.body.querySelector<HTMLButtonElement>('button[role="switch"]')!;
const isOn = () => toggle().getAttribute("aria-checked") === "true";
const dialog = () => document.body.querySelector('[role="alertdialog"]');
const click = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const confirmButton = () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Run for real")!;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("run actions for real", () => {
  it("starts off, asks once per session, and is off again every time the playground opens", async () => {
    await open();
    expect(isOn()).toBe(false);
    expect(document.body.textContent).not.toContain("audit log");

    // The first time, a confirm dialog; cancelling leaves it off.
    await click(toggle());
    expect(dialog()).not.toBeNull();
    expect(isOn()).toBe(false);
    await click([...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!);
    expect(isOn()).toBe(false);

    await click(toggle());
    await click(confirmButton());
    expect(isOn()).toBe(true);
    expect(document.body.textContent).toContain("Each run is in the audit log");

    // Leaving the playground and coming back: off again.
    await close();
    await open();
    expect(isOn()).toBe(false);

    // The same session does not ask again.
    await click(toggle());
    expect(dialog()).toBeNull();
    expect(isOn()).toBe(true);
    await click(toggle());
    expect(isOn()).toBe(false);
  });
});
