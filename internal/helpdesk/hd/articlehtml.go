package hd

import (
	"html"
	"regexp"
	"strconv"
	"strings"

	"github.com/microcosm-cc/bluemonday"
	xhtml "golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// A knowledge base article (contracts/api.md "Article body") is the rich-text allowlist and
// the wiki blocks that read the same for anyone: tables, callouts, toggles, columns, to-do
// lists, dividers, colours, alignment, code with its language and images with a caption.
// Every value is checked as the wiki's are; nothing that runs, loads a frame, links to the
// team's own records or styles freely survives.
var (
	articleDivTypes = regexp.MustCompile(`^(callout|columns|column|detailsContent)$`)

	articlePolicy = newArticlePolicy()
)

func newArticlePolicy() *bluemonday.Policy {
	p := newRichPolicy()
	allowArticleBlocks(p)
	// Figures from imported articles.
	p.AllowElements("figure", "figcaption")
	return p
}

// allowArticleBlocks adds the blocks articles and wiki pages share to p.
func allowArticleBlocks(p *bluemonday.Policy) {
	// A to-do's checkbox is the app's to draw: its <label> goes with what is in it.
	p.SkipElementsContent("label")
	p.AllowElements("hr", "div", "details", "summary", "mark", "table", "thead", "tbody", "tr", "th", "td", "colgroup", "col")

	// Colours of a block or of a run of text, and alignment.
	p.AllowAttrs("data-color").Matching(wikiTone).OnElements("p", "h1", "h2", "h3", "li", "ul", "ol", "blockquote", "details", "span")
	p.AllowAttrs("data-bg").Matching(wikiTone).OnElements("p", "h1", "h2", "h3", "li", "ul", "ol", "blockquote", "details", "mark")
	p.AllowStyles("text-align").MatchingEnum("left", "center", "right", "justify").OnElements("p", "h1", "h2", "h3")

	// To-do lists.
	p.AllowAttrs("data-type").Matching(regexp.MustCompile(`^taskList$`)).OnElements("ul")
	p.AllowAttrs("data-type").Matching(regexp.MustCompile(`^taskItem$`)).OnElements("li")
	p.AllowAttrs("data-checked").Matching(regexp.MustCompile(`^(true|false)$`)).OnElements("li")

	// Callouts, columns and toggles; a toggle heading's level.
	p.AllowAttrs("data-type").Matching(articleDivTypes).OnElements("div")
	p.AllowAttrs("data-icon").Matching(emojiText).OnElements("div")
	p.AllowAttrs("data-tone").Matching(wikiTone).OnElements("div")
	p.AllowAttrs("data-heading").Matching(regexp.MustCompile(`^[123]$`)).OnElements("details")

	// Images: width (percent of the column), alignment, caption.
	p.AllowAttrs("data-width").Matching(integer).OnElements("img")
	p.AllowAttrs("data-align").Matching(regexp.MustCompile(`^(left|center|right)$`)).OnElements("img")
	p.AllowAttrs("data-caption").Matching(shortText).OnElements("img")

	// Code blocks keep their language; tables their spans and column widths.
	p.AllowAttrs("class").Matching(codeLang).OnElements("code")
	p.AllowAttrs("colspan", "rowspan").Matching(integer).OnElements("th", "td")
	p.AllowAttrs("colwidth").Matching(colWidths).OnElements("th", "td")
	p.AllowStyles("width", "min-width").Matching(pixels).OnElements("col", "table")
}

// SanitizeArticle reduces a knowledge base article to the rich-text allowlist and the
// article blocks.
func SanitizeArticle(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	return strings.TrimSpace(articlePolicy.Sanitize(raw))
}

// ArticleLayout readies sanitized article HTML for a page that shows it (the help center,
// whose policy allows only its own style sheet): an image with a caption, a width or an
// alignment becomes a figure that shows them, a table scrolls sideways in a wrapper of its
// own rather than widening the page, and a block's alignment is an attribute the sheet reads
// (`data-align`) instead of a style. Everything else is copied as it is.
func ArticleLayout(clean string) string {
	if !strings.Contains(clean, "<img") && !strings.Contains(clean, "<table") && !strings.Contains(clean, "style=") {
		return clean
	}
	var b strings.Builder
	z := xhtml.NewTokenizer(strings.NewReader(clean))
	for {
		tt := z.Next()
		switch tt {
		case xhtml.ErrorToken:
			return b.String()
		case xhtml.EndTagToken:
			name, _ := z.TagName()
			b.Write(z.Raw())
			if atom.Lookup(name) == atom.Table {
				b.WriteString("</div>")
			}
			continue
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
		default:
			b.Write(z.Raw())
			continue
		}
		raw := append([]byte(nil), z.Raw()...)
		tok := z.Token()
		switch tok.DataAtom {
		case atom.Table:
			b.WriteString(`<div class="od-table">`)
			b.WriteString(unstyled(tok, raw))
		case atom.Img:
			b.WriteString(figure(tok, raw))
		default:
			b.WriteString(unstyled(tok, raw))
		}
	}
}

// unstyled is a start tag without its style: a text alignment (the only style a block
// keeps besides a table's widths) becomes data-align.
func unstyled(tok xhtml.Token, raw []byte) string {
	at := -1
	for i, a := range tok.Attr {
		if a.Key == "style" {
			at = i
		}
	}
	if at < 0 {
		return string(raw)
	}
	style := tok.Attr[at].Val
	tok.Attr = append(tok.Attr[:at:at], tok.Attr[at+1:]...)
	if m := textAlign.FindStringSubmatch(style); m != nil && m[1] != "left" {
		tok.Attr = append(tok.Attr, xhtml.Attribute{Key: "data-align", Val: m[1]})
	}
	return tok.String()
}

var textAlign = regexp.MustCompile(`text-align:\s*(left|center|right|justify)`)

// figure is an image as the editor laid it out: its width, alignment and caption.
func figure(img xhtml.Token, raw []byte) string {
	var width, align, caption string
	for _, a := range img.Attr {
		switch a.Key {
		case "data-width":
			width = a.Val
		case "data-align":
			align = a.Val
		case "data-caption":
			caption = a.Val
		}
	}
	if width == "" && align == "" && caption == "" {
		return string(raw)
	}
	var b strings.Builder
	b.WriteString(`<figure class="od-figure"`)
	if align == "left" || align == "right" {
		b.WriteString(` data-align="` + align + `"`)
	}
	b.WriteString(">")
	if n, err := strconv.Atoi(width); err == nil && n > 0 && n < 100 {
		// The width to the nearest 5%, which the page's style sheet sizes (no inline styles:
		// the help center's policy allows only its own sheet).
		step := min(95, max(10, (n+2)/5*5))
		b.WriteString(`<span class="od-figure-box" data-w="` + strconv.Itoa(step) + `">`)
		b.Write(raw)
		b.WriteString(`</span>`)
	} else {
		b.Write(raw)
	}
	if caption != "" {
		b.WriteString("<figcaption>" + html.EscapeString(caption) + "</figcaption>")
	}
	b.WriteString("</figure>")
	return b.String()
}

// ArticleText is an article's words for excerpts, search and Ollie: HTMLToText, with each
// table row on a line of its own (its cells between " | "), each to-do marked [x] or [ ]
// and each image's caption.
func ArticleText(raw string) string {
	if !strings.Contains(raw, "<table") && !strings.Contains(raw, "taskItem") && !strings.Contains(raw, "data-caption") {
		return HTMLToText(raw)
	}
	body := &xhtml.Node{Type: xhtml.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := xhtml.ParseFragment(strings.NewReader(raw), body)
	if err != nil {
		return HTMLToText(raw)
	}
	for _, n := range nodes {
		body.AppendChild(n)
	}
	flattenArticle(body)
	var b strings.Builder
	for c := body.FirstChild; c != nil; c = c.NextSibling {
		_ = xhtml.Render(&b, c)
	}
	return HTMLToText(b.String())
}

func flattenArticle(n *xhtml.Node) {
	if n.Type == xhtml.ElementNode {
		switch {
		case n.DataAtom == atom.Tr:
			var cells []string
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				if c.Type == xhtml.ElementNode && (c.DataAtom == atom.Td || c.DataAtom == atom.Th) {
					cells = append(cells, strings.Join(strings.Fields(nodeText(c)), " "))
				}
			}
			for c := n.FirstChild; c != nil; c = n.FirstChild {
				n.RemoveChild(c)
			}
			// A row is one line: </tr> ends it.
			n.AppendChild(&xhtml.Node{Type: xhtml.TextNode, Data: strings.Join(cells, " | ")})
			return
		case n.DataAtom == atom.Img && attrOf(n, "data-caption") != "" && n.Parent != nil:
			// An image's caption is words of the article.
			p := &xhtml.Node{Type: xhtml.ElementNode, Data: "p", DataAtom: atom.P}
			p.AppendChild(&xhtml.Node{Type: xhtml.TextNode, Data: attrOf(n, "data-caption")})
			n.Parent.InsertBefore(p, n.NextSibling)
			return
		case n.DataAtom == atom.Li && attrOf(n, "data-type") == "taskItem":
			mark := "[ ] "
			if attrOf(n, "data-checked") == "true" {
				mark = "[x] "
			}
			n.InsertBefore(&xhtml.Node{Type: xhtml.TextNode, Data: mark}, n.FirstChild)
		}
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		flattenArticle(c)
	}
}

// nodeText is the text in n, with a space after each paragraph or line break in it.
func nodeText(n *xhtml.Node) string {
	if n.Type == xhtml.TextNode {
		return n.Data
	}
	var b strings.Builder
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		b.WriteString(nodeText(c))
		if c.Type == xhtml.ElementNode && (c.DataAtom == atom.P || c.DataAtom == atom.Br || c.DataAtom == atom.Li || c.DataAtom == atom.Div) {
			b.WriteString(" ")
		}
	}
	return b.String()
}

func attrOf(n *xhtml.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}
