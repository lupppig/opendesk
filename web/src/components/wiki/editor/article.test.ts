import { getHTMLFromFragment, getSchema } from "@tiptap/core";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { articleExtensions } from "./extensions";
import { ARTICLE_BLOCKS, slashItems, type MenuSources } from "./items";
import raw from "../../../../../internal/helpdesk/hd/testdata/article_editor.html?raw";

// What a knowledge base article's editor writes: the markup hd.SanitizeArticle keeps
// (internal/helpdesk/hd/testdata/article_editor.html is this editor's own output, which the
// Go sanitizer test reads too), and nothing of the wiki's own blocks.
const t = ((k: string) => k) as unknown as TFunction<"wiki">;
const schema = getSchema(articleExtensions({ t, placeholder: () => "", pickImage: () => {} }));
const roundTrip = (html: string) => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return getHTMLFromFragment(PMDOMParser.fromSchema(schema).parse(el).content, schema);
};
const fixture = raw.trim();

const P = "3dcb61fa-abc6-47ac-9916-06acf5b7fdf7";

describe("the article editor's HTML", () => {
  it("writes every article block as the shared fixture has it", () => {
    expect(roundTrip(fixture)).toBe(fixture);
    for (const block of ['data-type="callout"', "<table", "<details", 'data-type="taskList"', 'data-type="columns"', "data-caption", 'class="language-go"', "<mark", "text-align", "<hr>"])
      expect(fixture).toContain(block);
  });

  it("leaves out the wiki's own blocks: pages, people, tickets, files, embeds, equations", () => {
    const out = roundTrip(
      `<p>Ask <span data-type="mention" data-id="${P}">@Maya</span> about <a data-type="page" data-id="${P}" href="/wiki/${P}">Refunds</a>, <span data-type="inline-math" data-latex="x"></span>.</p>` +
        `<div data-type="transclusion" data-id="${P}"></div><div data-type="embed" data-url="https://www.youtube.com/watch?v=x"></div>` +
        `<div data-type="file" data-src="https://example.com/a.pdf" data-name="a.pdf"></div><div data-type="database" data-id="${P}"></div>` +
        `<div data-type="toc"></div><div data-type="button" data-label="Go" data-action="link" data-url="https://example.com"></div>` +
        `<p data-block-id="${P}">Kept</p>`,
    );
    expect(out).not.toMatch(/data-type="(mention|page|inline-math|transclusion|embed|file|database|toc|button)"|data-id|data-block-id|data-latex/);
    expect(out).toContain("Refunds");
    expect(out).toContain("<p>Kept</p>");
  });

  it("offers only the article blocks in the slash menu", () => {
    const s = { t, ollie: () => true } as unknown as MenuSources;
    const ids = slashItems("", s, ARTICLE_BLOCKS).map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining(["text", "h2", "callout", "table", "toggle", "todo", "code", "image", "divider", "col2"]));
    for (const id of ids) expect(ARTICLE_BLOCKS.has(id)).toBe(true);
    expect(ids).not.toContain("ai");
    // Colours show for a query, as in the wiki.
    expect(slashItems("red", s, ARTICLE_BLOCKS).some((i) => i.id === "color-red")).toBe(true);
    expect(slashItems("embed", s, ARTICLE_BLOCKS).some((i) => i.id === "embed")).toBe(false);
  });
});
