import { describe, expect, it } from "vitest";
import { localized, resolveConfig } from "./config";

const base = {
  workspace_name: "Acme",
  greeting: "Hi! How can we help?",
  title: "Support",
  subtitle: "We reply fast",
  launcher_label: "Chat",
  intro: "Ask anything",
  offline_message: "We're away",
  suggestions: ["Track my order"],
  topics: [
    { id: "tp_billing", label: "Billing" },
    { id: "tp_sales", label: "Sales" },
  ],
};

describe("widget texts per language", () => {
  it("shows the visitor's language's own texts, field by field, else the defaults", () => {
    const c = resolveConfig({
      ...base,
      texts: { de: { greeting: "Hallo! Wie können wir helfen?", title: "Hilfe", suggestions: ["Bestellung verfolgen"], topics: { tp_billing: "Rechnung" } } },
    });
    const de = localized(c, "de");
    expect(de).toMatchObject({
      greeting: "Hallo! Wie können wir helfen?",
      title: "Hilfe",
      subtitle: "We reply fast",
      launcher_label: "Chat",
      intro: "Ask anything",
      offline_message: "We're away",
      suggestions: ["Bestellung verfolgen"],
      topics: [
        { id: "tp_billing", label: "Rechnung" },
        { id: "tp_sales", label: "Sales" },
      ],
    });
    // Another language, or none of its own, reads the defaults as they are.
    expect(localized(c, "fr")).toBe(c);
    expect(localized(null, "de")).toBeNull();
    // The same config and language give the same object, so nothing redraws for it.
    expect(localized(c, "de")).toBe(de);
  });

  it("reads only supported languages and texts within their limits", () => {
    const c = resolveConfig({
      ...base,
      texts: {
        xx: { title: "Nope" },
        "de-DE": { title: "Nope" },
        "zh-CN": { launcher_label: "聊天".repeat(20), suggestions: ["a"], topics: { tp_sales: "S" } },
        nl: { title: "  " },
      } as never,
    });
    expect(Object.keys(c.texts ?? {})).toEqual(["zh-CN"]);
    const zh = localized(c, "zh-CN");
    expect(zh.launcher_label).toHaveLength(24);
    expect(zh.suggestions).toEqual(["Track my order"]);
    expect(zh.topics?.[1].label).toBe("Sales");
  });

  it("an older server without texts reads as none", () => {
    expect(resolveConfig(base).texts).toEqual({});
  });
});
