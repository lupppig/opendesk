import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import { fieldLink, type CustomField, type FieldValue } from "../fields";
import { FieldsSection } from "./FieldsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const field = (key: string, type: CustomField["type"], i: number) =>
  ({ id: `f-${key}`, key, name: key[0].toUpperCase() + key.slice(1), type, entity: "contact", options: [], required_on_solve: false, archived: false, position: i, description: "" }) as unknown as CustomField;
const fields = [field("site", "url", 0), field("billing", "email", 1), field("notes", "text", 2)];

describe("fieldLink", () => {
  it("links http and https URLs and shows them without the scheme", () => {
    expect(fieldLink({ type: "url" }, "https://www.example.com/a?b=1")).toEqual({ href: "https://www.example.com/a?b=1", text: "example.com/a?b=1" });
    expect(fieldLink({ type: "url" }, "http://example.com/")).toEqual({ href: "http://example.com/", text: "example.com" });
  });
  it("leaves any other scheme as text", () => {
    for (const v of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "example.com", "JaVaScRiPt:alert(1)"]) expect(fieldLink({ type: "url" }, v)).toBeNull();
  });
  it("makes an address a mailto link, and nothing else", () => {
    expect(fieldLink({ type: "email" }, "ada@example.com")).toEqual({ href: "mailto:ada@example.com", text: "ada@example.com" });
    expect(fieldLink({ type: "email" }, "ada@example.com?bcc=x@y.z")).toBeNull();
    expect(fieldLink({ type: "text" }, "https://example.com")).toBeNull();
    expect(fieldLink({ type: "url" }, 3)).toBeNull();
  });
});

describe("FieldsSection links", () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = (values: Record<string, FieldValue>, disabled = false) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <TooltipProvider>
            <FieldsSection fields={fields} values={values} onChange={() => {}} disabled={disabled} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("opens a Link in a new tab and an Email as mailto, with editing behind the pencil", async () => {
    await render({ site: "https://example.com/docs", billing: "ada@example.com" });
    const links = [...host.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/docs", "mailto:ada@example.com"]);
    expect(links[0].target).toBe("_blank");
    expect(links[0].rel).toBe("noopener noreferrer");
    expect(links[0].textContent).toBe("example.com/docs");

    const edit = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Site"]')!;
    expect(edit).toBeTruthy();
    await act(async () => edit.click());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Site"]')!;
    expect(input.value).toBe("https://example.com/docs");
    expect(document.activeElement).toBe(input);
  });

  it("shows a value with another scheme as text, and an empty field still opens the editor", async () => {
    await render({ site: "javascript:alert(1)" });
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain("javascript:alert(1)");

    const empty = [...host.querySelectorAll("button")].find((b) => b.textContent === "Empty")!;
    await act(async () => empty.click());
    expect(host.querySelector('input[aria-label="Billing"]')).toBeTruthy();
  });

  it("keeps the link but no pencil when the fields are read only", async () => {
    await render({ site: "https://example.com" }, true);
    expect(host.querySelector("a")).toBeTruthy();
    expect(host.querySelector('button[aria-label="Edit Site"]')).toBeNull();
  });
});
