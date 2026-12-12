package wikiport

import (
	"strings"
	"testing"

	"github.com/useopendesk/opendesk/internal/helpdesk/wikiconv"
)

const pageBodySource = `## Refund escalation

Refunds over *100 euros* go to the **team lead**, ~~not~~ the ==agent==.
A second line stays in the paragraph.

| Plan | Limit |
| --- | --- |
| Free | 50 |
| Pro | 500 |

---

- one
- two
  - nested

1. first
2. second

- [x] done
- [ ] open

> [!warning] Heads up
> Check the order first.

` + "```go\nfmt.Println(\"hi\")\n```" + `

See [the policy](https://example.com/policy).
`

func TestPageBodyKeepsTheFormattingMarkdownWrites(t *testing.T) {
	body := PageBody(pageBodySource)
	for _, want := range []string{"<h2", "<em>100 euros</em>", "<strong>team lead</strong>", "<s>not</s>", "<mark>agent</mark>", "<table", "<hr", "<br", "<ul", "<ol", `data-type="callout"`, "<pre", `href="https://example.com/policy"`} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %s:\n%s", want, body)
		}
	}
}

func TestPageBodyRoundTripsThroughMarkdown(t *testing.T) {
	once := wikiconv.Markdown(PageBody(pageBodySource), wikiconv.MarkdownOptions{})
	twice := wikiconv.Markdown(PageBody(once), wikiconv.MarkdownOptions{})
	if once != twice {
		t.Fatalf("a read and write again changes the page:\n--- first\n%s\n--- second\n%s", once, twice)
	}
	for _, want := range []string{"## Refund escalation", "*100 euros*", "**team lead**", "| Plan | Limit |", "---", "- [x] done", "[the policy](https://example.com/policy)"} {
		if !strings.Contains(once, want) {
			t.Errorf("markdown lacks %q:\n%s", want, once)
		}
	}
}

func TestPageBodyKeepsTheFilesOfAPage(t *testing.T) {
	const id = "0b6d9f3e-5a3c-4d0e-9d38-6a6f4f1d2c11"
	body := PageBody("![Diagram](/v1/attachments/" + id + ")\n\n[Spec](/v1/attachments/" + id + ")")
	if strings.Count(body, "/v1/attachments/"+id) != 2 {
		t.Fatalf("a page's own files are dropped:\n%s", body)
	}
}

func TestPageBodyDropsWhatTheWikiRefuses(t *testing.T) {
	body := PageBody("Hello <script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n![y](/v1/attachments/not-a-file)")
	for _, bad := range []string{"<script", "javascript:", "not-a-file"} {
		if strings.Contains(body, bad) {
			t.Errorf("body keeps %q:\n%s", bad, body)
		}
	}
	if !strings.Contains(body, "Hello") {
		t.Errorf("body lost its text:\n%s", body)
	}
}

func TestPageBodyReadsLinksToPagesAndBlocks(t *testing.T) {
	const page, block = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	body := PageBody("See [Escalation](/wiki/" + page + ") and [its steps](/wiki/" + page + "#" + block + ").")
	for _, want := range []string{
		`<a data-type="page" data-id="` + page + `" href="/wiki/` + page + `" rel="nofollow noreferrer">Escalation</a>`,
		`<a data-type="page" data-id="` + page + `" data-block="` + block + `" href="/wiki/` + page + `#` + block + `" rel="nofollow noreferrer">its steps</a>`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %s:\n%s", want, body)
		}
	}
}

func TestPageBodyRoundTripsLinksToPages(t *testing.T) {
	const page, block = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	src := `<p>See <a data-type="page" data-id="` + page + `" data-block="` + block + `" href="/wiki/` + page + `#` + block + `" rel="nofollow noreferrer">its steps</a>.</p>`
	md := wikiconv.Markdown(src, wikiconv.MarkdownOptions{PagePaths: true})
	if back := PageBody(md); back != src {
		t.Fatalf("a link to a page changed:\n%s\n%s", src, back)
	}
}

func TestKeepBlockIDs(t *testing.T) {
	const a, b, c = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	old := `<h2 data-block-id="` + a + `">Refunds</h2><p data-block-id="` + b + `">One</p><p data-block-id="` + c + `">Two</p>`
	for name, tc := range map[string]struct{ body, want string }{
		"unchanged": {`<h2>Refunds</h2><p>One</p><p>Two</p>`, old},
		"an edited paragraph keeps its id": {
			`<h2>Refunds</h2><p>One, reworded</p><p>Two</p>`,
			`<h2 data-block-id="` + a + `">Refunds</h2><p data-block-id="` + b + `">One, reworded</p><p data-block-id="` + c + `">Two</p>`,
		},
		"a new block gets none": {
			`<h2>Refunds</h2><p>New</p><p>One</p><p>Two</p>`,
			`<h2 data-block-id="` + a + `">Refunds</h2><p>New</p><p data-block-id="` + b + `">One</p><p data-block-id="` + c + `">Two</p>`,
		},
		"a moved block keeps its id": {
			`<p>Two</p><h2>Refunds</h2><p>One</p>`,
			`<p data-block-id="` + c + `">Two</p><h2 data-block-id="` + a + `">Refunds</h2><p data-block-id="` + b + `">One</p>`,
		},
	} {
		t.Run(name, func(t *testing.T) {
			if got := KeepBlockIDs(tc.body, old); got != tc.want {
				t.Fatalf("got  %s\nwant %s", got, tc.want)
			}
		})
	}
}
