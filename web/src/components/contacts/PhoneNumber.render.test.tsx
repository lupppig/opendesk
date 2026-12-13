import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { i18n } from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PhoneConnection } from "@/lib/api/types";
import { qk } from "@/lib/queries";
import { PhoneNumber } from "./PhoneNumber";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function show(node: React.ReactNode, connections: Partial<PhoneConnection>[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.phoneConnections, connections);
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
}

describe("PhoneNumber", () => {
  it("is a tel: link without a phone system", async () => {
    await show(<PhoneNumber phone="+32 470 12 34 56" />, []);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("tel:+32470123456");
  });

  it("is a tel: link with a phone system", async () => {
    await show(<PhoneNumber phone="+32 470 12 34 56" />, [{ provider: "aircall" }]);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("tel:+32470123456");
  });

  it("stays text when the number is not dialable", async () => {
    await show(<PhoneNumber phone="ask reception" />, []);
    expect(container.querySelector("a, [role=link]")).toBeNull();
    expect(container.textContent).toBe("ask reception");
  });

  it("calls from inside a row link without opening the row", async () => {
    const opened = vi.fn();
    await show(
      <a href="/contacts/c-1" onClick={opened}>
        <PhoneNumber phone="0470 12 34 56" inLink />
      </a>,
      [],
    );
    expect(container.querySelectorAll("a")).toHaveLength(1);
    const call = container.querySelector<HTMLElement>("[role=link]")!;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => call.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(opened).not.toHaveBeenCalled();
  });
});
