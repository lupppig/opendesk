import { Extension } from "@tiptap/core";

/** Keep the mail quote marker when the rich editor reads or writes the block. */
export const ReplyQuote = Extension.create({
  name: "replyQuote",
  addGlobalAttributes() {
    return [{
      types: ["blockquote"],
      attributes: {
        replyQuote: {
          default: false,
          parseHTML: (element: HTMLElement) => element.classList.contains("gmail_quote"),
          renderHTML: (attrs) => attrs.replyQuote ? { class: "gmail_quote" } : {},
        },
      },
    }];
  },
});

/** The inserted quote is editable but does not count as text the person wrote. */
export function splitReplyQuote(html: string): { body: string; quoted: string } {
  if (!html.includes("gmail_quote")) return { body: html, quoted: "" };
  const template = document.createElement("template");
  template.innerHTML = html;
  const quote = template.content.querySelector("blockquote.gmail_quote");
  if (!quote) return { body: html, quoted: "" };
  quote.remove();
  return { body: template.innerHTML, quoted: quote.outerHTML };
}
