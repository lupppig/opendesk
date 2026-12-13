package hd

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// What the article editor writes (testdata/article_editor.html, every block
// components/wiki/editor's articleExtensions offers; the web's article.test.ts reads the same
// file) keeps each block through SanitizeArticle.
func TestSanitizeArticleKeepsEditorBlocks(t *testing.T) {
	raw, err := os.ReadFile("testdata/article_editor.html")
	if err != nil {
		t.Fatal(err)
	}
	out := SanitizeArticle(string(raw))
	keep := []string{
		`<h1>Big heading</h1>`,
		`<h2 style="text-align: center">Centered</h2>`,
		`<p data-color="red" data-bg="yellow">`,
		`<span data-color="blue">blue text</span>`,
		`<mark data-bg="green">highlight</mark>`,
		`<strong>bold</strong>`,
		`<a href="https://example.com" rel="nofollow noreferrer noopener" target="_blank">a link</a>`,
		`<p style="text-align: right">Right</p>`,
		`<li data-color="purple">`,
		`<ul data-type="taskList"><li data-checked="true" data-type="taskItem"><div><p>Done</p></div></li>`,
		`<details><summary>Toggle</summary><div data-type="detailsContent"><p>Hidden text</p></div></details>`,
		`<details data-heading="2"><summary>Toggle heading</summary>`,
		`<div data-icon="⚠️" data-tone="orange" data-type="callout"><p>Mind the gap.</p></div>`,
		`<div data-type="columns"><div data-type="column"><p>Left</p></div>`,
		`<pre><code class="language-go">func main() {}</code></pre>`,
		`<img src="https://example.com/a.png" alt="A screenshot" data-width="60" data-align="left" data-caption="A caption">`,
		`<hr>`,
		`<table style="min-width: 160px"><colgroup><col style="min-width: 80px">`,
		`<th><p>Plan</p></th>`,
		`<td><p>$10</p></td>`,
	}
	for _, k := range keep {
		if !strings.Contains(out, k) {
			t.Errorf("lost %s\nin %s", k, out)
		}
	}
	if strings.Contains(out, "<input") || strings.Contains(out, "<label") || strings.Contains(out, "<span></span>") {
		t.Errorf("a to-do's checkbox is drawn by the page, never stored: %s", out)
	}
	if strings.Contains(out, "wiki-toggle") {
		t.Errorf("a class reached an article: %s", out)
	}
	if again := SanitizeArticle(out); again != out {
		t.Errorf("not stable:\n%s\n%s", out, again)
	}
}

// Wiki blocks that point at the team's own pages, people, tickets and files, embeds, and
// anything that runs or styles freely never reach an article.
func TestSanitizeArticleRefuses(t *testing.T) {
	const id = "3dcb61fa-abc6-47ac-9916-06acf5b7fdf7"
	cases := map[string]string{
		"script":           `<p>a</p><script>alert(1)</script>`,
		"handler":          `<p onclick="alert(1)">a</p>`,
		"iframe":           `<iframe src="https://evil.example"></iframe>`,
		"javascript link":  `<a href="javascript:alert(1)">x</a>`,
		"free style":       `<p style="background:url(https://x.example)">a</p>`,
		"style on a div":   `<div data-type="callout" style="position: fixed">a</div>`,
		"table style":      `<table style="position: fixed"><tr><td>a</td></tr></table>`,
		"unknown tone":     `<span data-color="url(x)">a</span>`,
		"unknown bg":       `<mark data-bg="evil">a</mark>`,
		"callout tone":     `<div data-type="callout" data-tone="evil">a</div>`,
		"callout icon":     `<div data-type="callout" data-icon="<b>">x</div>`,
		"code class":       `<code class="evil one">a</code>`,
		"class on a p":     `<p class="evil">a</p>`,
		"img width huge":   `<img src="https://x.example/a.png" data-width="1e9">`,
		"img align":        `<img src="https://x.example/a.png" data-align="evil">`,
		"heading level":    `<details data-heading="evil"><summary>s</summary></details>`,
		"embed":            `<div data-type="embed" data-url="https://www.youtube.com/watch?v=evil">x</div>`,
		"file":             `<div data-type="file" data-src="/v1/attachments/` + id + `" data-name="evil.pdf">x</div>`,
		"bookmark":         `<div data-type="bookmark" data-url="https://evil.example">x</div>`,
		"synced block":     `<div data-type="transclusion" data-id="` + id + `">x</div>`,
		"database":         `<div data-type="database" data-id="` + id + `" data-view="evil">x</div>`,
		"subpage":          `<div data-type="subpage" data-id="` + id + `">x</div>`,
		"ticket list":      `<div data-type="tickets" data-id="` + id + `" data-limit="5">x</div>`,
		"button":           `<div data-type="button" data-label="Go" data-action="link" data-url="https://evil.example">x</div>`,
		"toc":              `<div data-type="toc">x</div>`,
		"block equation":   `<div data-type="block-math" data-latex="evil">x</div>`,
		"inline equation":  `<span data-type="inline-math" data-latex="evil">x</span>`,
		"page link":        `<a data-type="page" data-id="` + id + `" href="/wiki/` + id + `">x</a>`,
		"ticket link":      `<a data-type="ticket" data-id="` + id + `" href="/tickets/1">x</a>`,
		"date":             `<time data-type="date" datetime="2026-11-06" data-reminder="` + id + `">x</time>`,
		"comment":          `<span data-comment="` + id + `">x</span>`,
		"footnote":         `<p>a<sup data-type="footnote" data-note="` + id + `">1</sup></p>`,
		"block id":         `<p data-block-id="` + id + `">x</p>`,
		"unknown div type": `<div data-type="script">x</div>`,
	}
	bad := regexp.MustCompile(`(?i)script|onclick|iframe|javascript:|background|url\(|evil|position|1e9|&lt;b&gt;|data-type="(embed|file|bookmark|transclusion|database|subpage|tickets|button|toc|block-math|inline-math|page|ticket|date|footnote|script)"|data-(comment|block-id|reminder|note|id|src|url|latex)=|<time`)
	for name, in := range cases {
		if out := SanitizeArticle(in); bad.MatchString(out) {
			t.Errorf("%s: kept %q", name, out)
		}
	}
}

// The help center draws an image's width, alignment and caption as a figure, scrolls a
// table in its own wrapper, and reads alignment from an attribute: its policy allows no
// inline style.
func TestArticleLayout(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"figure", `<img src="https://x.example/a.png" alt="A" data-width="62" data-align="left" data-caption="Tom &amp; Jerry">`,
			`<figure class="od-figure" data-align="left"><span class="od-figure-box" data-w="60"><img src="https://x.example/a.png" alt="A" data-width="62" data-align="left" data-caption="Tom &amp; Jerry"></span><figcaption>Tom &amp; Jerry</figcaption></figure>`},
		{"caption only", `<img src="https://x.example/a.png" data-caption="C">`,
			`<figure class="od-figure"><img src="https://x.example/a.png" data-caption="C"><figcaption>C</figcaption></figure>`},
		{"plain image", `<p><img src="https://x.example/a.png" alt="A"></p>`, `<p><img src="https://x.example/a.png" alt="A"></p>`},
		{"table", `<table style="min-width: 160px"><colgroup><col style="min-width: 80px"></colgroup><tbody><tr><td><p>a</p></td></tr></tbody></table><p>after</p>`,
			`<div class="od-table"><table><colgroup><col></colgroup><tbody><tr><td><p>a</p></td></tr></tbody></table></div><p>after</p>`},
		{"alignment", `<h2 style="text-align: center">C</h2><p style="text-align: left">L</p>`, `<h2 data-align="center">C</h2><p>L</p>`},
		{"nothing to do", `<p>plain</p>`, `<p>plain</p>`},
	}
	for _, c := range cases {
		if got := ArticleLayout(c.in); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
	}
}

// Ollie, search and excerpts read a table row per line and a to-do's state; a toggle's
// summary and a callout stay apart from the text around them.
func TestArticleText(t *testing.T) {
	raw, err := os.ReadFile("testdata/article_editor.html")
	if err != nil {
		t.Fatal(err)
	}
	got := ArticleText(SanitizeArticle(string(raw)))
	for _, want := range []string{
		"Plan | Price\nPro | $10",
		"[x] Done",
		"[ ] To do",
		"Toggle\nHidden text",
		"Mind the gap.",
		"A caption",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "<") {
		t.Errorf("markup left:\n%s", got)
	}
	if got := ArticleText("<p>Just <strong>text</strong></p>"); got != "Just text" {
		t.Errorf("plain: %q", got)
	}
}
